/* apps/api/src/env.ts */

// reads and checks configuration once at startup, so a missing secret stops the
// server immediately instead of surfacing later as a failed login

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

const jwtSecret = required('JWT_SECRET');
// a short secret can be brute-forced offline from any token, which lets anyone forge logins
if (process.env.NODE_ENV === 'production' && jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters in production');
}

export const env = {
  isProduction: process.env.NODE_ENV === 'production',
  databaseUrl: required('DATABASE_URL'),
  jwtSecret,
  // sends the email verification / password reset codes (R7)
  resendApiKey: required('RESEND_API_KEY'),

  // comma-separated list of origins allowed to call the API from a browser context
  // the Electron dev server is http://localhost:3000; a packaged app loads from file://, which sends Origin "null"
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,null')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),

  // set when the API sits behind exactly one reverse proxy (cloudflared in docker-compose), so req.ip is
  // the client's address from X-Forwarded-For rather than the proxy's. Off by default: without a
  // proxy in front, trusting that header would let anyone reset their per-IP rate limits.
  trustProxy: process.env.TRUST_PROXY === 'true',
};
