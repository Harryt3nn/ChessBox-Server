import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appRouter } from './appRouter';
import { fakePrisma } from '../testing/fakePrisma';
import { lastCodeFor, mailerControl, outbox } from '../testing/outbox';

// R7: emailed codes. The limiters are module-wide, so every test uses its own IP and addresses

let n = 0;
function setup() {
  const i = ++n;
  const db = fakePrisma([
    { id: 'verified', username: `ver${i}`, email: `ver${i}@example.com` },
    { id: 'unverified', username: `unv${i}`, email: `unv${i}@example.com`, emailVerifiedAt: null },
  ]);
  const ip = `10.50.${Math.floor(i / 250)}.${i % 250}`;
  return { db, i, verified: `ver${i}@example.com`, unverified: `unv${i}@example.com`, asGuest: appRouter.createCaller({ prisma: db.prisma, userId: null, ip }) };
}

beforeEach(() => {
  outbox.length = 0;
  mailerControl.failNext = false;
});
afterEach(() => vi.useRealTimers());

describe('auth.sendCode', () => {
  it("emails a 'verify' code to an unverified account and stores only its hash", async () => {
    const { db, asGuest, unverified } = setup();
    await expect(asGuest.auth.sendCode({ email: unverified, purpose: 'verify' })).resolves.toEqual({ ok: true });
    const code = lastCodeFor(unverified)!;
    expect(code).toMatch(/^\d{6}$/);
    expect(db.codes).toHaveLength(1);
    expect(db.codes[0]).toMatchObject({ userId: 'unverified', purpose: 'verify', tries: 0, usedAt: null });
    expect(db.codes[0].codeHash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(JSON.stringify(db.codes)).not.toContain(`"${code}"`);
    expect(db.codes[0].expiresAt.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(db.codes[0].expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });

  it("emails a 'reset' code to any existing account, verified or not, and trims / lowercases the address", async () => {
    const { asGuest, verified, unverified } = setup();
    await asGuest.auth.sendCode({ email: `  ${verified.toUpperCase()} `, purpose: 'reset' });
    await asGuest.auth.sendCode({ email: unverified, purpose: 'reset' });
    expect(outbox.map(m => m.to)).toEqual([verified, unverified]);
  });

  it('answers the same, but sends nothing, for an unknown address or a verified one asking to verify', async () => {
    const { db, asGuest, verified, i } = setup();
    await expect(asGuest.auth.sendCode({ email: `nobody${i}@example.com`, purpose: 'verify' })).resolves.toEqual({ ok: true });
    await expect(asGuest.auth.sendCode({ email: `nobody${i}@example.com`, purpose: 'reset' })).resolves.toEqual({ ok: true });
    await expect(asGuest.auth.sendCode({ email: verified, purpose: 'verify' })).resolves.toEqual({ ok: true });
    expect(outbox).toHaveLength(0);
    expect(db.codes).toHaveLength(0);
  });

  it('a new code kills the earlier unused one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { db, asGuest, unverified } = setup();
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    vi.setSystemTime(Date.now() + 61_000);
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    expect(outbox).toHaveLength(2);
    expect(db.codes).toHaveLength(1);
    expect(db.codes[0].codeHash).toBe(createHash('sha256').update(lastCodeFor(unverified)!).digest('hex'));
  });

  it('refuses a second code for the same address + purpose within 60 s, for real and unknown addresses alike', async () => {
    const { asGuest, unverified, i } = setup();
    for (const email of [unverified, `nobody${i}@example.com`]) {
      await asGuest.auth.sendCode({ email, purpose: 'verify' });
      await expect(asGuest.auth.sendCode({ email, purpose: 'verify' }))
        .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS', message: 'Too many codes requested. Try again in 60 seconds.' });
    }
    // the other purpose has its own cooldown
    await expect(asGuest.auth.sendCode({ email: unverified, purpose: 'reset' })).resolves.toEqual({ ok: true });
  });

  it('allows 5 codes an hour per address, even 60 s apart, then refuses until the hour is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { asGuest, verified } = setup();
    for (let k = 0; k < 5; k++) {
      await asGuest.auth.sendCode({ email: verified, purpose: 'reset' });
      vi.setSystemTime(Date.now() + 61_000);
    }
    await expect(asGuest.auth.sendCode({ email: verified, purpose: 'reset' }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS', message: expect.stringMatching(/^Too many codes requested\. Try again in \d+ seconds\.$/) });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await expect(asGuest.auth.sendCode({ email: verified, purpose: 'reset' })).resolves.toEqual({ ok: true });
    expect(outbox).toHaveLength(6);
  });

  it('caps one IP at 10 requests an hour across addresses', async () => {
    const { asGuest, i } = setup();
    for (let k = 0; k < 10; k++) await asGuest.auth.sendCode({ email: `spray${i}-${k}@example.com`, purpose: 'reset' });
    await expect(asGuest.auth.sendCode({ email: `spray${i}-10@example.com`, purpose: 'reset' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it("when Resend fails: says so, keeps no code, and doesn't count it against the cooldown", async () => {
    const { db, asGuest, unverified } = setup();
    mailerControl.failNext = true;
    await expect(asGuest.auth.sendCode({ email: unverified, purpose: 'verify' }))
      .rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: "Couldn't send the email. Try again in a minute." });
    expect(db.codes).toHaveLength(0);
    await expect(asGuest.auth.sendCode({ email: unverified, purpose: 'verify' })).resolves.toEqual({ ok: true });
    expect(outbox).toHaveLength(1);
  });

  it('refuses a bad address or purpose', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.sendCode({ email: 'not-an-email', purpose: 'verify' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(asGuest.auth.sendCode({ email: 'a@example.com', purpose: 'login' as never })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
