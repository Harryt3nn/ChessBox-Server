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

// D73: Cloudflare Tunnel replaced Caddy, so the host publishes no ports at all
describe('docker-compose', () => {
  const compose = readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8');
  const services = ['postgres', 'migrate', 'api', 'cloudflared'];
  const block = (name: string) => compose.match(new RegExp(`^  ${name}:\\r?\\n((?:    .*\\r?\\n|\\r?\\n)*)`, 'm'))?.[1] ?? '';

  it('runs a pinned cloudflared that needs TUNNEL_TOKEN, and no Caddy', () => {
    expect(block('cloudflared')).toMatch(/image: cloudflare\/cloudflared:\d{4}\.\d+\.\d+\r?$/m);
    expect(block('cloudflared')).toMatch(/TUNNEL_TOKEN: \$\{TUNNEL_TOKEN:\?/);
    expect(compose).not.toMatch(/caddy|DOMAIN/i);
  });

  it('publishes no ports on the host', () => {
    expect(compose).not.toMatch(/^\s*ports:/m);
  });

  it('sends every service\'s logs to journald', () => {
    expect(compose).toMatch(/&logging\r?\n\s+driver: journald/);
    for (const name of services) expect(block(name), name).toMatch(/logging: \*logging/);
  });

  it('allows the packaged app and the dev server by default', () => {
    expect(block('api')).toMatch(/CORS_ORIGINS: \$\{CORS_ORIGINS:-null,http:\/\/localhost:3000\}/);
  });
});

// the image never built on the Pi: apps/api/tsconfig.json extends a root file the Dockerfile didn't copy
describe('Dockerfile', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  const copied = [...dockerfile.matchAll(/^COPY (.+)$/gm)].flatMap(m => m[1].trim().split(/\s+/).slice(0, -1));

  it('copies every tsconfig the copied tsconfig.json extends', () => {
    const tsconfig = readFileSync(new URL('../../tsconfig.json', import.meta.url), 'utf8');
    const parent = tsconfig.match(/"extends":\s*"\.\.\/\.\.\/([^"]+)"/)?.[1];
    expect(copied).toContain('apps/api/tsconfig.json');
    expect(parent).toBeDefined();
    expect(copied).toContain(parent);
  });
});
