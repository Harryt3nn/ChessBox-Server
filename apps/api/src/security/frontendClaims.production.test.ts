import { afterAll, describe, expect, it, vi } from 'vitest';

// Pen test of FRONTEND_CHANGES.md claims that only hold in production (see frontendClaims.test.ts).
// env.ts reads its settings once at import, so they are set before the app loads.
vi.stubEnv('NODE_ENV', 'production');
vi.stubEnv('CORS_ORIGINS', 'https://chessbox.app');
const { buildApp } = await import('../app');

const app = await buildApp({ logger: false });
afterAll(() => app.close());

let ipCounter = 0;
const freshIp = () => `10.60.0.${++ipCounter}`;

const preflight = (origin: string) => app.inject({
  method: 'OPTIONS', url: '/trpc/auth.login', remoteAddress: freshIp(),
  headers: { origin, 'access-control-request-method': 'POST' },
});

describe('§2: CORS in production', () => {
  it('allows a listed origin', async () => {
    expect((await preflight('https://chessbox.app')).headers['access-control-allow-origin']).toBe('https://chessbox.app');
  });

  it('refuses an unlisted origin', async () => {
    expect((await preflight('https://evil.example')).headers['access-control-allow-origin']).toBeUndefined();
  });

  it('leaves clients that send no Origin (native apps) unaffected', async () => {
    const res = await app.inject({ method: 'GET', url: '/trpc/auth.me', remoteAddress: freshIp() });
    expect(res.statusCode).toBe(401);
  });
});

describe('Behaviour table: error payloads in production', () => {
  it('has no data.stack and keeps message and data.code', async () => {
    const res = await app.inject({ method: 'GET', url: '/trpc/auth.me', remoteAddress: freshIp() });
    const { error } = res.json();
    expect(error.data.stack).toBeUndefined();
    expect(error.data.code).toBe('UNAUTHORIZED');
    expect(typeof error.message).toBe('string');
  });
});
