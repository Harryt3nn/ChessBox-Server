import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { buildApp } from '../app';
import { appRouter } from '../routers/appRouter';
import { hashPassword } from '../auth/password';
import { signToken, userIdFromHeader } from '../auth/token';
import { env } from '../env';
import { fakePrisma } from '../testing/fakePrisma';

// Pen test of every claim in FRONTEND_CHANGES.md (dev mode). Each test asserts what the document
// promises the frontend, so a failure means the document and the server disagree.
// Production-only claims live in frontendClaims.production.test.ts.

let ipCounter = 0;
const freshIp = () => `10.50.0.${++ipCounter}`;

let harryHash: string;
beforeAll(async () => {
  harryHash = await hashPassword('correct-horse');
});

function setup() {
  const db = fakePrisma([{ id: 'harry', username: 'harry', email: 'h@example.com', passwordHash: harryHash }]);
  const ip = freshIp();
  return {
    db,
    asGuest: appRouter.createCaller({ prisma: db.prisma, userId: null, ip }),
    asHarry: appRouter.createCaller({ prisma: db.prisma, userId: 'harry', ip }),
  };
}

const compose = readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8');

const app = await buildApp({ logger: false });
afterAll(() => app.close());
afterEach(() => vi.unstubAllGlobals());

describe('Intro: auth scheme and tokens', () => {
  it('accepts Authorization: Bearer <token>', async () => {
    const { db } = setup();
    expect(await userIdFromHeader(db.prisma, `Bearer ${signToken('harry', 0)}`)).toBe('harry');
  });

  it('issues tokens that last 3 days', () => {
    const { exp, iat } = jwt.decode(signToken('harry', 0)) as { exp: number; iat: number };
    expect(exp - iat).toBe(3 * 24 * 60 * 60);
  });

  it('keeps existing tokens (no ver claim) valid', async () => {
    const { db } = setup();
    const legacy = jwt.sign({ sub: 'harry' }, env.jwtSecret, { algorithm: 'HS256', expiresIn: '3d' });
    expect(await userIdFromHeader(db.prisma, `Bearer ${legacy}`)).toBe('harry');
  });
});

describe('§1: production base URL', () => {
  it('does not publish port 3001 to the outside', () => {
    expect(compose).not.toMatch(/3001:3001/);
  });

  it('serves HTTPS through a Cloudflare Tunnel, with no ports published on the host', () => {
    expect(compose).toMatch(/cloudflared:/);
    expect(compose).not.toMatch(/^\s*ports:/m);
  });
});

describe('§2: CORS', () => {
  const preflight = (origin: string) => app.inject({
    method: 'OPTIONS', url: '/trpc/auth.login', remoteAddress: freshIp(),
    headers: { origin, 'access-control-request-method': 'POST' },
  });

  it('in development allows the Electron dev server and the packaged app (Origin "null")', async () => {
    expect((await preflight('http://localhost:3000')).headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect((await preflight('null')).headers['access-control-allow-origin']).toBe('null');
  });

  it('refuses other origins even in development', async () => {
    expect((await preflight('https://random-dev-origin.example')).headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reads the allow-list from CORS_ORIGINS', () => {
    expect(compose).toMatch(/\bCORS_ORIGINS:/);
  });
});

describe('§3: batches capped at 10', () => {
  it('rejects 11 calls with BAD_REQUEST "Batch call exceeds maximum size"', async () => {
    const res = await app.inject({ method: 'GET', url: `/trpc/${Array(11).fill('auth.me').join(',')}?batch=1`, remoteAddress: freshIp() });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/Batch call exceeds maximum size/i);
  });
});

describe('§4: login and register rate limits', () => {
  it('login allows 10 tries per IP + username, then TOO_MANY_REQUESTS; other usernames are unaffected', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 10; i++) {
      await expect(asGuest.auth.login({ username: 'harry', password: `wrong-pass-${i}` })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
    await expect(asGuest.auth.login({ username: 'harry', password: 'wrong-pass-10' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(asGuest.auth.login({ username: 'someone', password: 'wrong-pass' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('a successful login clears that username count', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 9; i++) await asGuest.auth.login({ username: 'harry', password: `wrong-pass-${i}` }).catch(() => {});
    await asGuest.auth.login({ username: 'harry', password: 'correct-horse' });
    for (let i = 0; i < 9; i++) {
      await expect(asGuest.auth.login({ username: 'harry', password: `again-pass-${i}` })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
  });

  it('login allows 30 password checks per IP across all usernames, even if some succeed', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 29; i++) {
      await expect(asGuest.auth.login({ username: `nobody${i}`, password: 'wrong-pass' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
    await asGuest.auth.login({ username: 'harry', password: 'correct-horse' });
    await expect(asGuest.auth.login({ username: 'harry', password: 'correct-horse' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('register allows 5 per IP per hour, then TOO_MANY_REQUESTS', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 5; i++) await asGuest.auth.register({ email: `n${i}@example.com`, username: `newuser${i}`, password: 'password1' });
    await expect(asGuest.auth.register({ email: 'n5@example.com', username: 'newuser5', password: 'password1' }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('over the limit, says "Too many attempts. Please try again in N minutes."', async () => {
    const { asGuest } = setup();
    for (let i = 0; i < 10; i++) await asGuest.auth.login({ username: 'harry', password: `wrong-pass-${i}` }).catch(() => {});
    await expect(asGuest.auth.login({ username: 'harry', password: 'wrong-pass-10' }))
      .rejects.toThrow(/^Too many attempts\. Please try again in \d+ minutes?\.$/);
  });

  it('applies a 300/min per-IP HTTP limit with a plain (non-tRPC) 429', async () => {
    const ip = freshIp();
    let res;
    for (let i = 0; i < 301; i++) res = await app.inject({ method: 'GET', url: '/trpc/auth.me', remoteAddress: ip });
    expect(res!.statusCode).toBe(429);
    expect(res!.json()).toEqual({ error: 'Too many requests' });
  });
});

describe('§5: shared schema changes', () => {
  it('trims and lowercases emails on register', async () => {
    const { asGuest } = setup();
    const out = await asGuest.auth.register({ email: '  New@Example.COM ', username: 'newbie', password: 'password1' });
    expect(out.email).toBe('new@example.com');
  });

  it('treats A@x.com and a@x.com as the same account', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.register({ email: 'H@Example.com', username: 'other1', password: 'password1' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: 'Email already in use' });
  });

  // login only checks the shape (see loginInputSchema), so tightening sign-up rules can't lock anyone out
  it('login with a password that breaks sign-up rules is just wrong credentials', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.login({ username: 'harry', password: 'abc' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('login with a username that breaks sign-up rules is just wrong credentials', async () => {
    const { asGuest } = setup();
    for (const bad of ['a.', 'ab', 'a'.repeat(21)]) {
      await expect(asGuest.auth.login({ username: bad, password: 'whatever1' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
  });

  it('login still refuses empty or oversized input before hashing', async () => {
    const { asGuest } = setup();
    await expect(asGuest.auth.login({ username: '', password: 'whatever1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(asGuest.auth.login({ username: 'harry', password: 'p'.repeat(129) })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('connect usernames must match [A-Za-z0-9_-] and be at most 50 chars', async () => {
    const { asHarry } = setup();
    for (const bad of ['../admin', 'a b', 'x?y=1', 'a'.repeat(51), '']) {
      await expect(asHarry.connections.connectLichess({ username: bad })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });
});

describe('Behaviour table', () => {
  it('user.me returns exactly { id, username, email, lichessName, chesscomName }', async () => {
    const { asHarry } = setup();
    const me = await asHarry.user.me();
    expect(Object.keys(me!).sort()).toEqual(['chesscomName', 'email', 'id', 'lichessName', 'username']);
  });

  it('simultaneous duplicate sign-ups give one success and one CONFLICT, never INTERNAL_SERVER_ERROR', async () => {
    const { asGuest } = setup();
    const signUp = () => asGuest.auth.register({ email: 'race@example.com', username: 'racer', password: 'password1' });
    const results = await Promise.allSettled([signUp(), signUp()]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const failure = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    // both the email and the username clash here; either index may be the one that stops it
    expect(failure.reason).toMatchObject({ code: 'CONFLICT' });
    expect(['Email already in use', 'Username already taken']).toContain(failure.reason.message);
  });

  it('a missing provider account is NOT_FOUND', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    const { asHarry } = setup();
    await expect(asHarry.connections.connectChesscom({ username: 'ghost' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('an unreachable provider is BAD_GATEWAY "Failed to reach Lichess"', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });
    const { asHarry } = setup();
    await expect(asHarry.connections.connectLichess({ username: 'someone' }))
      .rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'Failed to reach Lichess' });
  });

  it('a hanging provider times out after 8 s with BAD_GATEWAY', async () => {
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
    }));
    const { asHarry } = setup();
    const started = Date.now();
    await expect(asHarry.connections.connectLichess({ username: 'slowpoke' })).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(Date.now() - started).toBeLessThan(8_500);
  });

  it('GET /health answers 503 { status: "error" } when the database is down', async () => {
    // the test database points at nothing, so this is the 503 case
    const res = await app.inject({ method: 'GET', url: '/health', remoteAddress: freshIp() });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error' });
  });

  it('compose healthcheck uses /health', () => {
    expect(compose).toMatch(/3001\/health/);
  });
});

describe('Error codes table', () => {
  it('auth.me for a deleted user is NOT_FOUND', async () => {
    const { db } = setup();
    const ghost = appRouter.createCaller({ prisma: db.prisma, userId: 'deleted-user', ip: freshIp() });
    await expect(ghost.auth.me()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a missing or forged token is UNAUTHORIZED', async () => {
    const { db } = setup();
    expect(await userIdFromHeader(db.prisma, undefined)).toBeNull();
    const forged = jwt.sign({ sub: 'harry' }, 'not-the-secret', { algorithm: 'HS256' });
    expect(await userIdFromHeader(db.prisma, `Bearer ${forged}`)).toBeNull();
    await expect(appRouter.createCaller({ prisma: db.prisma, userId: null, ip: freshIp() }).user.me())
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('an expired token is rejected', async () => {
    const { db } = setup();
    const expired = jwt.sign({ sub: 'harry', ver: 0, exp: Math.floor(Date.now() / 1000) - 10 }, env.jwtSecret, { algorithm: 'HS256' });
    expect(await userIdFromHeader(db.prisma, `Bearer ${expired}`)).toBeNull();
  });
});
