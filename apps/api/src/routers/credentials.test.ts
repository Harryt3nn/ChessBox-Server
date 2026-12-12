import { beforeAll, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { appRouter } from './appRouter';
import { Prisma } from '../generated/prisma/client';
import { hashPassword, verifyPassword } from '../auth/password';
import { userIdFromHeader } from '../auth/token';
import { env } from '../env';
import { fakePrisma } from '../testing/fakePrisma';

// T19 / D26-D28: login + register rate limits, change password, change username.
// The limiters are module-wide, so each test uses its own IP to start from a clean count.

let ipCounter = 0;
const freshIp = () => `10.0.0.${++ipCounter}`;

let harryHash: string;
beforeAll(async () => {
  harryHash = await hashPassword('correct-horse');
});

function setup() {
  const db = fakePrisma([{ id: 'harry', username: 'harry', email: 'h@example.com', passwordHash: harryHash }, { id: 'taken', username: 'rival_9' }]);
  const ip = freshIp();
  const asGuest = appRouter.createCaller({ prisma: db.prisma, userId: null, ip });
  const asHarry = appRouter.createCaller({ prisma: db.prisma, userId: 'harry', ip });
  return { db, ip, asGuest, asHarry };
}

const failLogins = async (caller: ReturnType<typeof setup>['asGuest'], times: number) => {
  for (let i = 0; i < times; i++) {
    await expect(caller.auth.login({ username: 'harry', password: 'wrong-password' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  }
};

describe('login rate limit (D26)', () => {
  it('blocks the 11th try in 15 minutes for that IP + username, even with the right password', async () => {
    const { asGuest } = setup();
    await failLogins(asGuest, 10);
    await expect(asGuest.auth.login({ username: 'harry', password: 'correct-horse' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('only counts that IP: the same account from another IP can still sign in', async () => {
    const { db, asGuest } = setup();
    await failLogins(asGuest, 10);
    const elsewhere = appRouter.createCaller({ prisma: db.prisma, userId: null, ip: freshIp() });
    await expect(elsewhere.auth.login({ username: 'harry', password: 'correct-horse' })).resolves.toMatchObject({ user: { id: 'harry' } });
  });

  it('a successful login clears the count, so typos never add up to a lockout', async () => {
    const { asGuest } = setup();
    await failLogins(asGuest, 9);
    await asGuest.auth.login({ username: 'harry', password: 'correct-horse' });
    await failLogins(asGuest, 10);
  });

  it('treats usernames case-insensitively for the count', async () => {
    const { asGuest } = setup();
    await failLogins(asGuest, 10);
    await expect(asGuest.auth.login({ username: 'HARRY', password: 'whatever1' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });
});

describe('login input checks shape only', () => {
  it('lets in an older account whose name and password break the current sign-up rules', async () => {
    const oldHash = await hashPassword('short');
    const db = fakePrisma([{ id: 'old', username: 'ab', email: 'old@example.com', passwordHash: oldHash }]);
    const asGuest = appRouter.createCaller({ prisma: db.prisma, userId: null, ip: freshIp() });
    await expect(asGuest.auth.login({ username: 'ab', password: 'short' })).resolves.toMatchObject({ user: { id: 'old', username: 'ab' } });
  });

  it('accepts up to 64 / 128 chars and refuses one more, or an empty field', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.login({ username: 'u'.repeat(64), password: 'p'.repeat(128) }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
    for (const input of [{ username: 'u'.repeat(65), password: 'password1' }, { username: 'harry', password: 'p'.repeat(129) }, { username: '', password: 'password1' }, { username: 'harry', password: '' }]) {
      await expect(asGuest.auth.login(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  it('answers a wrong password or a name sign-up would never allow with the same Invalid credentials', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.login({ username: 'harry', password: 'x' })).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
    await expect(asGuest.auth.login({ username: 'no spaces!', password: 'correct-horse' })).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
  });
});

describe('register rate limit (D26)', () => {
  it('allows 5 sign-ups per IP per hour, then refuses', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 5; i++) {
      await asGuest.auth.register({ email: `new${i}@example.com`, username: `newbie${i}`, password: 'password1' });
    }
    await expect(asGuest.auth.register({ email: 'six@example.com', username: 'newbie6', password: 'password1' }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });
});

describe('register email normalisation', () => {
  it('stores the email trimmed and lowercased', async () => {
    const { db, asGuest } = setup();
    const res = await asGuest.auth.register({ email: '  New.Person@Example.COM ', username: 'newperson', password: 'password1' });
    expect(res).toEqual({ needsVerification: true, email: 'new.person@example.com' });
    expect(db.rows.find(r => r.username === 'newperson')!.email).toBe('new.person@example.com');
  });

  it('treats a differently-cased copy of a taken email as taken', async () => {
    const { db, asGuest } = setup();
    await expect(asGuest.auth.register({ email: ' H@EXAMPLE.com', username: 'harry2', password: 'password1' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Email already in use' });
    expect(db.rows.some(r => r.username === 'harry2')).toBe(false);
  });

  it('still refuses something that is not an email once trimmed', async () => {
    const { asGuest } = setup();
    for (const email of ['   ', ' not-an-email ', 'two words@example.com']) {
      await expect(asGuest.auth.register({ email, username: 'newperson', password: 'password1' }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });
});

describe('register race (two sign-ups at once)', () => {
  // both sign-ups pass the duplicate check before either is saved, as two requests at once would
  function racing() {
    const s = setup();
    s.db.prisma.user.findFirst = (async () => null) as never;
    return s;
  }

  it('lets one of two simultaneous sign-ups for the same name win and tells the other it is taken', async () => {
    const { db, asGuest } = setup();
    const results = await Promise.allSettled([
      asGuest.auth.register({ email: 'one@example.com', username: 'samename', password: 'password1' }),
      asGuest.auth.register({ email: 'two@example.com', username: 'samename', password: 'password1' }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT', message: 'Username already taken' } });
    expect(db.rows.filter(r => r.username === 'samename')).toHaveLength(1);
  });

  it('names the email when that is the index that clashed', async () => {
    const { asGuest } = racing();
    await expect(asGuest.auth.register({ email: 'h@example.com', username: 'brandnew', password: 'password1' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Email already in use' });
    await expect(asGuest.auth.register({ email: 'fresh@example.com', username: 'harry', password: 'password1' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Username already taken' });
  });

  it('also reads the classic engine shape, where meta.target lists the fields', async () => {
    const { db, asGuest } = setup();
    db.prisma.user.create = (async () => {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta: { target: ['email'] } });
    }) as never;
    await expect(asGuest.auth.register({ email: 'new@example.com', username: 'brandnew', password: 'password1' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Email already in use' });
  });

  it('passes any other database error on instead of calling it a conflict', async () => {
    const { db, asGuest } = setup();
    db.prisma.user.create = (async () => { throw new Error('connection lost'); }) as never;
    await expect(asGuest.auth.register({ email: 'new@example.com', username: 'brandnew', password: 'password1' }))
      .rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });
});

describe('user.changePassword (D28)', () => {
  it('stores a new hash when the current password is right', async () => {
    const { db, asHarry } = setup();
    await expect(asHarry.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'battery-staple' }))
      .resolves.toEqual({ ok: true, token: expect.any(String) });
    const stored = db.rows.find(r => r.id === 'harry')!.passwordHash;
    expect(await verifyPassword('battery-staple', stored)).toBe(true);
    expect(await verifyPassword('correct-horse', stored)).toBe(false);
  });

  it('refuses a wrong current password and keeps the old hash', async () => {
    const { db, asHarry } = setup();
    await expect(asHarry.user.changePassword({ currentPassword: 'nope-nope', newPassword: 'battery-staple' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Current password is incorrect' });
    expect(db.rows.find(r => r.id === 'harry')!.passwordHash).toBe(harryHash);
  });

  it('holds the new password to the password rules', async () => {
    const { asHarry } = setup();
    await expect(asHarry.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'short' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' }); // the readable message comes from the HTTP error formatter, which callers skip
  });

  it('shares the login limit, so the form is no faster for guessing than the login screen', async () => {
    const { asGuest, asHarry } = setup();
    await failLogins(asGuest, 10);
    await expect(asHarry.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'battery-staple' }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('needs a signed-in user', async () => {
    const { asGuest } = setup();
    await expect(asGuest.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'battery-staple' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('says NOT_FOUND for a token whose account is gone (D13 signs the desktop out on this)', async () => {
    const { db, ip } = setup();
    const ghost = appRouter.createCaller({ prisma: db.prisma, userId: 'deleted', ip });
    await expect(ghost.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'battery-staple' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('user.changeUsername (D28)', () => {
  it('renames when the password is right, and the new name signs in', async () => {
    const { db, asHarry, asGuest } = setup();
    await expect(asHarry.user.changeUsername({ password: 'correct-horse', newUsername: 'harry_t' })).resolves.toEqual({ username: 'harry_t' });
    expect(db.rows.find(r => r.id === 'harry')!.username).toBe('harry_t');
    await expect(asGuest.auth.login({ username: 'harry_t', password: 'correct-horse' })).resolves.toMatchObject({ user: { id: 'harry' } });
  });

  it('refuses a wrong password and leaves the name alone', async () => {
    const { db, asHarry } = setup();
    await expect(asHarry.user.changeUsername({ password: 'nope-nope', newUsername: 'harry_t' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Current password is incorrect' });
    expect(db.rows.find(r => r.id === 'harry')!.username).toBe('harry');
  });

  // taken names are caught by the unique index (P2002 in the fake too), which also covers two people racing for one name
  it('refuses a name someone else has', async () => {
    const { asHarry } = setup();
    await expect(asHarry.user.changeUsername({ password: 'correct-horse', newUsername: 'rival_9' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Username already taken' });
  });

  it('keeping the same name is a no-op, not a conflict with yourself', async () => {
    const { asHarry } = setup();
    await expect(asHarry.user.changeUsername({ password: 'correct-horse', newUsername: 'harry' })).resolves.toEqual({ username: 'harry' });
  });

  it('holds the new name to the username rules', async () => {
    const { asHarry } = setup();
    await expect(asHarry.user.changeUsername({ password: 'correct-horse', newUsername: 'no spaces!' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('user.deleteAccount (D62)', () => {
  const bearer = (token: string) => `Bearer ${token}`;

  it('deletes the account when the password is right, and the other devices are signed out', async () => {
    const { db, asGuest, asHarry, ip } = setup();
    const otherDevice = (await asGuest.auth.login({ username: 'harry', password: 'correct-horse' })).token;
    db.rows.find(r => r.id === 'harry')!.lichessName = 'harry_lichess';

    await expect(asHarry.user.deleteAccount({ password: 'correct-horse' })).resolves.toEqual({ ok: true });
    expect(db.rows.some(r => r.id === 'harry')).toBe(false);

    // the other device's token still decodes to the id, and auth.me answers NOT_FOUND, which the desktop treats as signed out
    const userId = await userIdFromHeader(db.prisma, bearer(otherDevice));
    expect(userId).toBe('harry');
    const asOtherDevice = appRouter.createCaller({ prisma: db.prisma, userId, ip });
    await expect(asOtherDevice.auth.me()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('frees the name and email, and the old login no longer works', async () => {
    const { asGuest, asHarry } = setup();
    await asHarry.user.deleteAccount({ password: 'correct-horse' });
    await expect(asGuest.auth.login({ username: 'harry', password: 'correct-horse' })).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
    await expect(asGuest.auth.register({ email: 'h@example.com', username: 'harry', password: 'password1' })).resolves.toEqual({ needsVerification: true, email: 'h@example.com' });
  });

  it('refuses a wrong password and keeps the account', async () => {
    const { db, asHarry } = setup();
    await expect(asHarry.user.deleteAccount({ password: 'nope-nope' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Current password is incorrect' });
    expect(db.rows.some(r => r.id === 'harry')).toBe(true);
  });

  it('shares the login limit, so it is no faster for guessing than the login screen', async () => {
    const { db, asGuest, asHarry } = setup();
    await failLogins(asGuest, 10);
    await expect(asHarry.user.deleteAccount({ password: 'correct-horse' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(db.rows.some(r => r.id === 'harry')).toBe(true);
  });

  it('checks only the shape of the password: empty or over 128 chars is refused, 128 is checked', async () => {
    const { db, asHarry } = setup();
    await expect(asHarry.user.deleteAccount({ password: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(asHarry.user.deleteAccount({ password: 'p'.repeat(129) })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(asHarry.user.deleteAccount({ password: 'p'.repeat(128) })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(db.rows.some(r => r.id === 'harry')).toBe(true);
  });

  it('needs a signed-in user, and a second delete from a stale token is NOT_FOUND', async () => {
    const { asGuest, asHarry } = setup();
    await expect(asGuest.user.deleteAccount({ password: 'correct-horse' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await asHarry.user.deleteAccount({ password: 'correct-horse' });
    await expect(asHarry.user.deleteAccount({ password: 'correct-horse' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers NOT_FOUND if another device deleted the account between the password check and the delete', async () => {
    const { db, asHarry } = setup();
    const realDelete = db.prisma.user.delete;
    db.prisma.user.delete = (async (args: { where: { id: string } }) => {
      await realDelete(args as never); // the other device wins
      return realDelete(args as never);
    }) as never;
    await expect(asHarry.user.deleteAccount({ password: 'correct-horse' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('token version (D43)', () => {
  const bearer = (token: string) => `Bearer ${token}`;
  const loginToken = async (caller: ReturnType<typeof setup>['asGuest']) =>
    (await caller.auth.login({ username: 'harry', password: 'correct-horse' })).token;
  const changePassword = (caller: ReturnType<typeof setup>['asHarry']) =>
    caller.user.changePassword({ currentPassword: 'correct-horse', newPassword: 'battery-staple' });

  it('accepts a login token', async () => {
    const { db, asGuest } = setup();
    expect(await userIdFromHeader(db.prisma, bearer(await loginToken(asGuest)))).toBe('harry');
  });

  it('a password change rejects older tokens and the fresh one works', async () => {
    const { db, asGuest, asHarry } = setup();
    const before = await loginToken(asGuest);
    const { token } = await changePassword(asHarry);
    expect(await userIdFromHeader(db.prisma, bearer(before))).toBeNull();
    expect(await userIdFromHeader(db.prisma, bearer(token))).toBe('harry');
  });

  it('a second change rejects the token the first one handed out', async () => {
    const { db, asHarry } = setup();
    const { token: first } = await changePassword(asHarry);
    await asHarry.user.changePassword({ currentPassword: 'battery-staple', newPassword: 'correct-horse' });
    expect(await userIdFromHeader(db.prisma, bearer(first))).toBeNull();
  });

  it('a token from before the deploy (no ver) counts as version 0', async () => {
    const { db, asHarry } = setup();
    const preDeploy = jwt.sign({ sub: 'harry' }, env.jwtSecret, { expiresIn: '3d' });
    expect(await userIdFromHeader(db.prisma, bearer(preDeploy))).toBe('harry');
    await changePassword(asHarry);
    expect(await userIdFromHeader(db.prisma, bearer(preDeploy))).toBeNull();
  });

  it('a username change keeps every token valid', async () => {
    const { db, asGuest, asHarry } = setup();
    const before = await loginToken(asGuest);
    await asHarry.user.changeUsername({ password: 'correct-horse', newUsername: 'harry_t' });
    expect(db.rows.find(r => r.id === 'harry')!.tokenVersion).toBe(0);
    expect(await userIdFromHeader(db.prisma, bearer(before))).toBe('harry');
  });

  it('rejects a missing header, a non-Bearer header, a bad signature and an expired token', async () => {
    const { db } = setup();
    const expired = jwt.sign({ sub: 'harry', ver: 0, exp: Math.floor(Date.now() / 1000) - 60 }, env.jwtSecret);
    const forged = jwt.sign({ sub: 'harry', ver: 0 }, 'not-the-secret');
    for (const header of [undefined, 'Basic abc', bearer('not.a.jwt'), bearer(forged), bearer(expired)]) {
      expect(await userIdFromHeader(db.prisma, header)).toBeNull();
    }
  });

  it("lets a deleted account's id through, so procedures answer NOT_FOUND (D13)", async () => {
    const { db } = setup();
    const ghost = jwt.sign({ sub: 'deleted', ver: 0 }, env.jwtSecret);
    expect(await userIdFromHeader(db.prisma, bearer(ghost))).toBe('deleted');
  });
});

describe('user.me', () => {
  it('never sends the password hash', async () => {
    const { asHarry } = setup();
    const me = await asHarry.user.me();
    expect(me).toEqual({ id: 'harry', username: 'harry', email: 'h@example.com', lichessName: null, chesscomName: null });
  });
});
