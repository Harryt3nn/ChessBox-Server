import { afterAll, describe, expect, it, vi } from 'vitest';

// D69: with TRUST_PROXY=true the API trusts exactly one hop, the proxy in front of it (cloudflared in
// docker-compose). req.ip is then the last X-Forwarded-For entry, the one that proxy appended; anything
// to its left came from the client and is ignored. The TRUST_PROXY=false side lives in http.test.ts.
// env.ts reads TRUST_PROXY once at import, so it is set before the app loads. Vitest gives each test
// file its own modules, so the other files keep it off.
vi.stubEnv('TRUST_PROXY', 'true');
const { buildApp } = await import('../app');
const { limits, loginKey } = await import('./rateLimit');

const app = await buildApp({ logger: false });
afterAll(() => app.close());

const PROXY = '172.18.0.5'; // the proxy container, the only peer the API ever sees
const login = (username: string, forwardedFor: string) => app.inject({
  method: 'POST',
  url: '/trpc/auth.login',
  payload: JSON.stringify({ username, password: 'wrong-guess' }),
  headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
  remoteAddress: PROXY,
});

describe('behind the trusted proxy', () => {
  it('keys limits on the last X-Forwarded-For entry and ignores the spoofed one to its left', async () => {
    // a new spoofed left entry on every try, the same real address on the right
    for (let i = 1; i <= 10; i++) await login('harry', `6.6.6.${i}, 1.2.3.4`);

    expect(limits.login.retryIn(loginKey('1.2.3.4', 'harry'))).toBeGreaterThan(0);
    expect(limits.login.retryIn(loginKey('6.6.6.1', 'harry'))).toBe(0);
    expect(limits.login.retryIn(loginKey(PROXY, 'harry'))).toBe(0);

    const res = await login('harry', '6.6.6.6, 1.2.3.4');
    expect(res.statusCode).toBe(429);
    expect(res.json().error.data.code).toBe('TOO_MANY_REQUESTS');
  });

  it('gives two real addresses behind the same proxy separate login limits', async () => {
    for (let i = 1; i <= 10; i++) await login('alice', '2.2.2.2');
    expect((await login('alice', '2.2.2.2')).statusCode).toBe(429);

    // the test database points at nothing, so a try that got past the limiter ends in a database error
    const other = await login('alice', '3.3.3.3');
    expect(other.statusCode).toBe(500);
    expect(other.json().error.data.code).toBe('INTERNAL_SERVER_ERROR');
  });
});
