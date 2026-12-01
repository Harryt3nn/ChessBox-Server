/* apps/api/src/env.ts */

// Validated once at startup so a missing secret stops the process immediately
// instead of failing halfway through a request (e.g. after a user row is created).

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const isProduction = process.env.NODE_ENV === 'production';

const jwtSecret = required('JWT_SECRET');
if (isProduction && jwtSecret.length < 32) {
  console.error('JWT_SECRET must be at least 32 characters in production');
  process.exit(1);
}

// Comma-separated list of allowed browser origins, e.g.
// "https://chessbox.app,https://www.chessbox.app". Required in production;
// in development any origin is allowed when unset.
const corsOrigins = process.env.CORS_ORIGIN?.split(',')
  .map((o) => o.trim())
  .filter(Boolean);

if (isProduction && !corsOrigins?.length) {
  console.error('Missing required environment variable: CORS_ORIGIN');
  process.exit(1);
}

export const env = {
  isProduction,
  databaseUrl: required('DATABASE_URL'),
  jwtSecret,
  corsOrigin: corsOrigins?.length ? corsOrigins : true,
  port: Number(process.env.PORT ?? 3001),
  trustProxy: process.env.TRUST_PROXY === 'true',
} as const;
