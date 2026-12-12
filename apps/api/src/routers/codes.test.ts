import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appRouter } from './appRouter';
import { fakePrisma } from '../testing/fakePrisma';
import { userIdFromHeader } from '../auth/token';
import { hashPassword, verifyPassword } from '../auth/password';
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

describe('sign-up with an emailed code (register, login, verifyEmail)', () => {
  const signUp = (s: ReturnType<typeof setup>) =>
    s.asGuest.auth.register({ email: `New${s.i}@Example.com`, username: `new${s.i}`, password: 'password1' });

  it('register sends a code and no token; the code signs in and verifies the address', async () => {
    const s = setup();
    const email = `new${s.i}@example.com`;
    await expect(signUp(s)).resolves.toEqual({ needsVerification: true, email });
    const row = s.db.rows.find(r => r.email === email)!;
    expect(row.emailVerifiedAt).toBeNull();

    const res = await s.asGuest.auth.verifyEmail({ email, code: lastCodeFor(email)! });
    expect(res).toEqual({ token: expect.any(String), user: { id: row.id, username: `new${s.i}` } });
    expect(await userIdFromHeader(s.db.prisma, `Bearer ${res.token}`)).toBe(row.id);
    expect(row.emailVerifiedAt).toBeInstanceOf(Date);
    await expect(s.asGuest.auth.login({ username: `new${s.i}`, password: 'password1' })).resolves.toMatchObject({ user: { id: row.id } });
  });

  it('login refuses an unverified account with FORBIDDEN, but only once the password is right', async () => {
    const s = setup();
    await signUp(s);
    await expect(s.asGuest.auth.login({ username: `new${s.i}`, password: 'password1' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Verify your email first' });
    await expect(s.asGuest.auth.login({ username: `new${s.i}`, password: 'wrong-pass' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
  });

  it('when the email fails, sign-up still succeeds and "send again" works straight away', async () => {
    const s = setup();
    const email = `new${s.i}@example.com`;
    mailerControl.failNext = true;
    await expect(signUp(s)).resolves.toEqual({ needsVerification: true, email });
    expect(s.db.codes).toHaveLength(0);
    await s.asGuest.auth.sendCode({ email, purpose: 'verify' });
    await expect(s.asGuest.auth.verifyEmail({ email, code: lastCodeFor(email)! })).resolves.toMatchObject({ token: expect.any(String) });
  });

  it('signing up within a minute of someone asking a code for that address still makes the account', async () => {
    const s = setup();
    const email = `new${s.i}@example.com`;
    await s.asGuest.auth.sendCode({ email, purpose: 'verify' }); // no account yet: nothing sent, cooldown starts
    await expect(signUp(s)).resolves.toEqual({ needsVerification: true, email });
    expect(outbox).toHaveLength(0);
    expect(s.db.rows.some(r => r.email === email)).toBe(true);
  });

  it('accepts the code with spaces around it', async () => {
    const { asGuest, unverified } = setup();
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    await expect(asGuest.auth.verifyEmail({ email: unverified, code: ` ${lastCodeFor(unverified)} ` })).resolves.toMatchObject({ token: expect.any(String) });
  });

  it('allows 4 wrong tries and then the right code, but the code is dead after 5 wrong ones', async () => {
    const wrong = (code: string) => (code === '000000' ? '000001' : '000000');
    const a = setup();
    await a.asGuest.auth.sendCode({ email: a.unverified, purpose: 'verify' });
    const codeA = lastCodeFor(a.unverified)!;
    for (let k = 0; k < 4; k++) {
      await expect(a.asGuest.auth.verifyEmail({ email: a.unverified, code: wrong(codeA) }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
    }
    await expect(a.asGuest.auth.verifyEmail({ email: a.unverified, code: codeA })).resolves.toMatchObject({ token: expect.any(String) });

    const b = setup();
    await b.asGuest.auth.sendCode({ email: b.unverified, purpose: 'verify' });
    const codeB = lastCodeFor(b.unverified)!;
    for (let k = 0; k < 5; k++) await expect(b.asGuest.auth.verifyEmail({ email: b.unverified, code: wrong(codeB) })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(b.asGuest.auth.verifyEmail({ email: b.unverified, code: codeB }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
    expect(b.db.rows.find(r => r.id === 'unverified')!.emailVerifiedAt).toBeNull();
  });

  it('never lets more than 5 guesses through, even sent all at once', async () => {
    const { db, asGuest, unverified } = setup();
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    const code = lastCodeFor(unverified)!;
    const guesses = Array.from({ length: 9 }, (_, k) => String((Number(code) + k + 1) % 1_000_000).padStart(6, '0'));
    await Promise.allSettled(guesses.map(g => asGuest.auth.verifyEmail({ email: unverified, code: g })));
    expect(db.codes[0].tries).toBe(5);
    await expect(asGuest.auth.verifyEmail({ email: unverified, code })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses a code after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { asGuest, unverified } = setup();
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1000);
    await expect(asGuest.auth.verifyEmail({ email: unverified, code: lastCodeFor(unverified)! }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
  });

  it('a code works once, an older code dies when a new one is sent, and a reset code cannot verify', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { asGuest, unverified } = setup();
    await asGuest.auth.sendCode({ email: unverified, purpose: 'reset' });
    const resetCode = lastCodeFor(unverified)!;
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    const first = lastCodeFor(unverified)!;
    vi.setSystemTime(Date.now() + 61_000);
    await asGuest.auth.sendCode({ email: unverified, purpose: 'verify' });
    const second = lastCodeFor(unverified)!;

    if (resetCode !== second) await expect(asGuest.auth.verifyEmail({ email: unverified, code: resetCode })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    if (first !== second) await expect(asGuest.auth.verifyEmail({ email: unverified, code: first })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(asGuest.auth.verifyEmail({ email: unverified, code: second })).resolves.toMatchObject({ token: expect.any(String) });
    await expect(asGuest.auth.verifyEmail({ email: unverified, code: second })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('answers an unknown address exactly like a wrong code, and refuses a code that is not 6 digits', async () => {
    const { asGuest, i } = setup();
    await expect(asGuest.auth.verifyEmail({ email: `nobody${i}@example.com`, code: '123456' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
    for (const code of ['12345', '1234567', 'abcdef', '']) {
      await expect(asGuest.auth.verifyEmail({ email: `nobody${i}@example.com`, code })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });
});

describe('auth.resetPassword', () => {
  async function withPassword() {
    const s = setup();
    for (const row of s.db.rows) row.passwordHash = await hashPassword('old-password');
    return s;
  }
  const hashOf = (s: ReturnType<typeof setup>, id: string) => s.db.rows.find(r => r.id === id)!.passwordHash;

  it('sets the new password and signs every device out', async () => {
    const s = await withPassword();
    const { token: before } = await s.asGuest.auth.login({ username: `ver${s.i}`, password: 'old-password' });
    await s.asGuest.auth.sendCode({ email: s.verified, purpose: 'reset' });
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code: lastCodeFor(s.verified)!, newPassword: 'new-password' })).resolves.toEqual({ ok: true });

    expect(await verifyPassword('new-password', hashOf(s, 'verified'))).toBe(true);
    expect(await userIdFromHeader(s.db.prisma, `Bearer ${before}`)).toBeNull();
    await expect(s.asGuest.auth.login({ username: `ver${s.i}`, password: 'old-password' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(s.asGuest.auth.login({ username: `ver${s.i}`, password: 'new-password' })).resolves.toMatchObject({ user: { id: 'verified' } });
  });

  it('marks an unverified account verified, since the code proved the address', async () => {
    const s = await withPassword();
    await s.asGuest.auth.sendCode({ email: s.unverified, purpose: 'reset' });
    await s.asGuest.auth.resetPassword({ email: s.unverified, code: lastCodeFor(s.unverified)!, newPassword: 'new-password' });
    expect(s.db.rows.find(r => r.id === 'unverified')!.emailVerifiedAt).toBeInstanceOf(Date);
    await expect(s.asGuest.auth.login({ username: `unv${s.i}`, password: 'new-password' })).resolves.toMatchObject({ user: { id: 'unverified' } });
  });

  it('refuses a wrong code, a verify code, a used code and an unknown address alike, leaving the password alone', async () => {
    const s = await withPassword();
    const before = hashOf(s, 'unverified');
    await s.asGuest.auth.sendCode({ email: s.unverified, purpose: 'verify' });
    const verifyCode = lastCodeFor(s.unverified)!;
    await s.asGuest.auth.sendCode({ email: s.unverified, purpose: 'reset' });
    const resetCode = lastCodeFor(s.unverified)!;
    const attempts = [
      { email: s.unverified, code: resetCode === '000000' ? '000001' : '000000' },
      ...(verifyCode !== resetCode ? [{ email: s.unverified, code: verifyCode }] : []),
      { email: `nobody${s.i}@example.com`, code: resetCode },
    ];
    for (const a of attempts) {
      await expect(s.asGuest.auth.resetPassword({ ...a, newPassword: 'new-password' }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
    }
    expect(hashOf(s, 'unverified')).toBe(before);

    await s.asGuest.auth.resetPassword({ email: s.unverified, code: resetCode, newPassword: 'new-password' });
    await expect(s.asGuest.auth.resetPassword({ email: s.unverified, code: resetCode, newPassword: 'other-password' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That code is wrong or has expired.' });
  });

  it('holds the new password to the sign-up rules, before the code is tried', async () => {
    const s = await withPassword();
    await s.asGuest.auth.sendCode({ email: s.verified, purpose: 'reset' });
    const code = lastCodeFor(s.verified)!;
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code, newPassword: 'short' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code, newPassword: 'p'.repeat(65) })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(s.db.codes[0].tries).toBe(0);
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code, newPassword: 'p'.repeat(64) })).resolves.toEqual({ ok: true });
  });

  it('refuses a reset code after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = await withPassword();
    await s.asGuest.auth.sendCode({ email: s.verified, purpose: 'reset' });
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1000);
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code: lastCodeFor(s.verified)!, newPassword: 'new-password' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('shares the login limit per IP + address', async () => {
    const s = await withPassword();
    for (let k = 0; k < 10; k++) {
      await expect(s.asGuest.auth.resetPassword({ email: s.verified, code: '000000', newPassword: 'new-password' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    await expect(s.asGuest.auth.resetPassword({ email: s.verified, code: '000000', newPassword: 'new-password' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });
});
