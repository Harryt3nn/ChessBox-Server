This is the server-side code for ChessBox. 

It provides accounts for the [ChessBox desktop app](https://github.com/Harryt3nn/ChessBox): sign up / sign in, and linked Chess.com / Lichess usernames. Repertoires and games stay on the user's own machine; the server never sees them.

## Layout

```
chessbox-server/
├── apps/api/                 Fastify + tRPC API
│   ├── prisma/               schema.prisma and migrations
│   ├── src/
│   │   ├── index.ts          Starts the server
│   │   ├── app.ts            Fastify setup (buildApp): CORS, body limit, global rate limit, headers, /health
│   │   ├── env.ts            Reads and checks environment variables at startup
│   │   ├── trpc.ts           Context (session lookup), procedures, error formatting
│   │   ├── routers/          auth, connections, user
│   │   ├── auth/             password hashing, token signing and checking
│   │   ├── security/         In-memory rate limiter, per-action limits, and the pen tests
│   │   └── generated/prisma  Generated Prisma client (npx prisma generate)
│   ├── Dockerfile
│   └── .env.example          local development config
├── packages/shared/          zod input schemas + AppRouter type, used by API and desktop app
├── docker-compose.yml        postgres + migrate + api + caddy
├── Caddyfile                 HTTPS reverse proxy for the API
└── .env.example              production config for docker compose
```

## Configuration

For production, copy the root `.env.example` to `.env` in the repo root (compose reads it automatically). For local development, copy `apps/api/.env.example` to `apps/api/.env`. Both `.env` files are gitignored, so never commit them.

| Variable | Required | Description |
|---|---|---|
| `POSTGRES_PASSWORD` | compose | Password for the Postgres container |
| `JWT_SECRET` | yes | Signs session tokens. Use a long random value, e.g. `openssl rand -base64 48`. Changing it signs everyone out |
| `RESEND_API_KEY` | yes | Resend API key, used to email sign-up and password reset codes |
| `CORS_ORIGINS` | no | Comma-separated allowed browser origins. Default `http://localhost:3000,null` (Electron dev server and the packaged `file://` app); compose defaults it to `null` |
| `DOMAIN` | compose | Public hostname Caddy serves the API on and gets a Let's Encrypt certificate for |
| `TRUST_PROXY` | no | `true` makes the API trust one proxy hop's `X-Forwarded-For` for the client IP. Compose sets it, since Caddy sits in front. Leave it unset otherwise, or clients could fake their IP to dodge rate limits |
| `DATABASE_URL` | dev only | Only for `npm run dev` outside Docker; Compose builds its own |

The API refuses to start if `JWT_SECRET`, `DATABASE_URL` or `RESEND_API_KEY` is missing, or if `JWT_SECRET` is shorter than 32 characters in production.

## Running

From the repo root, with `.env` filled in:

```bash
docker compose up --build -d
```

Start-up order: Postgres becomes healthy, then the one-off `migrate` service runs `prisma migrate deploy` and exits. The API starts after that, then Caddy once the API's `/health` check passes. Ports 80 and 443 must reach the host and `DOMAIN` must resolve to it. The API container runs as the unprivileged `node` user with `NODE_ENV=production`.

Neither Postgres nor the API's port 3001 is published: only Caddy (80/443) is reachable from outside. For maintenance from the Pi itself, temporarily add `ports: ["127.0.0.1:5432:5432"]` to the `postgres` service.

### Local development

```bash
npm install
npm run dev          # tsx watch, reads apps/api/.env
```

This needs a reachable Postgres (`DATABASE_URL`). After changing `schema.prisma`, run `npx prisma migrate dev` from `apps/api` to create a migration, then `npx prisma generate`.

## API

All procedures are under `/trpc`. Inputs are validated with the zod schemas in `packages/shared`.

| Procedure | Access | Description |
|---|---|---|
| `auth.register` | public | Create an unverified account and email it a code. Returns `{ needsVerification, email }`, no token |
| `auth.verifyEmail` | public | Check the emailed code, mark the address verified and sign in (same output as `auth.login`) |
| `auth.sendCode` | public | Email a new code: `verify` for an unverified account, `reset` for any account. Same answer for addresses with no account |
| `auth.resetPassword` | public | Set a new password with a `reset` code; signs every device out |
| `auth.login` | public | Sign in with `username` and `password`. An unverified account gets `FORBIDDEN` once the password is right |
| `auth.me` | signed in | Current user. Never includes the password hash |
| `connections.connectLichess` | signed in | Check the Lichess account exists, then save it |
| `connections.connectChesscom` | signed in | Check the Chess.com account exists, then save it |
| `user.me` | signed in | Same safe fields as `auth.me` |
| `user.changePassword` | signed in | Re-asks the current password; signs out every other device and returns a fresh token |
| `user.changeUsername` | signed in | Re-asks the current password |
| `user.deleteAccount` | signed in | Re-check the password, then delete the account and everything stored with it |

`GET /health` returns `200 {"status":"ok"}` when the database answers and `503 {"status":"error"}` when it doesn't (2 s cap). The compose healthcheck uses it.

## Security

- **Passwords:** Argon2id (64 MB memory, 3 iterations), 8–64 characters. Login takes the same time whether or not the account exists.
- **Sessions:** HS256 JWTs with a 3-day expiry. Each token carries the user's `tokenVersion`, and changing the password bumps it, which signs out every other device. Logging out deletes the token on that device.
- **Accounts:** emails are trimmed and lowercased before sign-up, so `A@x.com` and `a@x.com` can't become two accounts (migration `20261201120000_normalize_emails` lowercases existing rows where that causes no clash). Two simultaneous sign-ups for the same email or username get `CONFLICT`, never a 500.
- **Rate limits** (in memory, reset on restart):

  | Action | Limit |
  |---|---|
  | Any request | 300 / min per IP |
  | Login (and password re-checks) | 10 / 15 min per IP + username, cleared on success |
  | Login (and password re-checks), any username | 30 / 15 min per IP, never cleared. Each check is an Argon2id hash that blocks the server for ~0.25 s, so this stops one IP from rotating usernames to keep it busy |
  | Register | 5 / hour per IP |
  | Link chess account | 10 / 15 min per user |
  | Batched calls | 10 per request |
  | Login, change password / username, delete account, verify email, reset password | 10 tries / 15 min per IP + account |
  | Sign-up | 5 / hour per IP |
  | Emailed codes | 1 / min and 5 / hour per address + purpose; 10 / hour per IP |

- **Email codes:** 6 digits, valid 15 minutes, single use, dead after 5 wrong tries. Only a SHA-256 hash is stored. Sending a new code kills the previous one. Accounts from before email codes count as verified.
- **Errors:** in production, unexpected errors return a generic message and no stack trace; validation errors return the first readable message.
- **Requests:** 64 KB body limit, CORS allow-list, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- **Upstream calls:** chess usernames limited to `[A-Za-z0-9_-]`, URL-encoded, 8 s timeout.
- **Network:** Caddy terminates HTTPS (with HSTS) and is the only published service.

## Tests

```bash
cd apps/api && npm test
```

The tests run against an in-memory fake database, so no Postgres is needed. `src/security/` holds the pen tests. `frontendClaims*.test.ts` checks every promise `FRONTEND_CHANGES.md` makes to the client, so a failure there means the doc and the server disagree.
