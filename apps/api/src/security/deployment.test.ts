import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// deployment-readiness checks from the pre-launch scan (2026-12-01)

describe('JWT_SECRET in production', () => {
  it('refuses to start with a secret shorter than 32 characters', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', 'short-secret');
    await expect(import('../env')).rejects.toThrow(/at least 32 characters/);
    vi.unstubAllEnvs();
  });
});

describe('Caddy', () => {
  const caddyfile = readFileSync(new URL('../../../../Caddyfile', import.meta.url), 'utf8');

  it('sends HSTS and hides the Server header', () => {
    expect(caddyfile).toMatch(/Strict-Transport-Security/);
    expect(caddyfile).toMatch(/-Server/);
  });
});
