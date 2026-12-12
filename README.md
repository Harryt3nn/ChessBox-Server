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
├── docker-compose.yml        postgres + migrate + api + cloudflared
├── scripts/backup-db.sh      nightly database backup, run by cron
└── .env.example              production config for docker compose
```

## Configuration

For production, copy the root `.env.example` to `.env` in the repo root (compose reads it automatically). For local development, copy `apps/api/.env.example` to `apps/api/.env`. Both `.env` files are gitignored, so never commit them.

| Variable | Required | Description |
|---|---|---|
| `POSTGRES_PASSWORD` | compose | Password for the Postgres container |
| `JWT_SECRET` | yes | Signs session tokens. Use a long random value, e.g. `openssl rand -base64 48`. Changing it signs everyone out |
| `RESEND_API_KEY` | yes | Resend API key, used to email sign-up and password reset codes |
| `CORS_ORIGINS` | no | Comma-separated allowed browser origins. Default `http://localhost:3000,null` (Electron dev server and the packaged `file://` app); compose defaults it to the same two |
| `TUNNEL_TOKEN` | compose | Cloudflare Tunnel token for the `cloudflared` service (Zero Trust → Networks → Tunnels) |
| `TRUST_PROXY` | no | `true` makes the API trust one proxy hop's `X-Forwarded-For` for the client IP. Compose sets it, since cloudflared sits in front and its last `X-Forwarded-For` entry is the address Cloudflare saw. Leave it unset otherwise, or clients could fake their IP to dodge rate limits |
| `DATABASE_URL` | dev only | Only for `npm run dev` outside Docker; Compose builds its own |

The API refuses to start if `JWT_SECRET`, `DATABASE_URL` or `RESEND_API_KEY` is missing, or if `JWT_SECRET` is shorter than 32 characters in production.

## Running

From the repo root, with `.env` filled in:

```bash
docker compose up --build -d
```

On the Pi the config lives in `apps/api/.env`, so every compose command there takes `--env-file ./apps/api/.env` (the backup script does the same).

Start-up order: Postgres becomes healthy, then the one-off `migrate` service runs `prisma migrate deploy` and exits. The API starts after that, then `cloudflared` once the API's `/health` check passes. The API container runs as the unprivileged `node` user with `NODE_ENV=production`.

### Cloudflare Tunnel

The API is public at `https://api.harrytennant.dev` through a Cloudflare Tunnel. `cloudflared` makes an outbound connection to Cloudflare, Cloudflare serves HTTPS for the hostname, and requests come down the tunnel to `http://api:3001`. The public hostname and that service URL are set on the tunnel in the Cloudflare dashboard, not in this repo.

The host publishes no ports at all: no port forwarding, no DNS `A` record pointing at the Pi, no certificates to renew. Neither Postgres nor the API's port 3001 is reachable from outside, or from the Tailscale address. For maintenance from the Pi itself, temporarily add `ports: ["127.0.0.1:5432:5432"]` to the `postgres` service.

### Logs

Every service logs to the host's journald, tagged `chessbox-<container name>` (container names as `docker compose ps` lists them, e.g. `chessbox-server-api-1`):

```bash
journalctl -t chessbox-chessbox-server-api-1 -f      # follow the API
journalctl -t chessbox-chessbox-server-api-1 --since "1 hour ago"
docker compose --env-file ./apps/api/.env logs api   # also works with the journald driver
```

Retention is the host's journald setting. In `/etc/systemd/journald.conf`, under `[Journal]`, set `Storage=persistent`, `MaxRetentionSec=30day` and `MaxFileSec=1day`, then `sudo systemctl restart systemd-journald`. That keeps 30 days.

### Backups

`scripts/backup-db.sh` runs `pg_dump` inside the postgres container and writes `~/chessbox-backups/chessbox-YYYYMMDD.sql.gz`. A failed dump leaves no file behind, and backups older than 7 days are deleted. It holds no password. Run it nightly from cron (`crontab -e`):

```
0 3 * * * /home/harryt3nn/chessbox-server/scripts/backup-db.sh >> /home/harryt3nn/chessbox-backups/backup.log 2>&1
```

To check a backup, restore it into a scratch database, never into `chessbox`:

```bash
docker compose --env-file ./apps/api/.env exec -T postgres createdb -U chessbox restore_test
gunzip -c ~/chessbox-backups/chessbox-YYYYMMDD.sql.gz | docker compose --env-file ./apps/api/.env exec -T postgres psql -q -U chessbox -d restore_test
docker compose --env-file ./apps/api/.env exec -T postgres psql -U chessbox -d restore_test -c 'SELECT count(*) FROM "User";'
docker compose --env-file ./apps/api/.env exec -T postgres dropdb -U chessbox restore_test
```

The backups sit on the same Pi as the database, so copy them somewhere else now and then.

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
- **Network:** Cloudflare terminates HTTPS and reaches the API only through the outbound tunnel. The host publishes no ports.

## Tests

```bash
cd apps/api && npm test
```

The tests run against an in-memory fake database, so no Postgres is needed. `src/security/` holds the pen tests. `frontendClaims*.test.ts` checks every promise `FRONTEND_CHANGES.md` makes to the client, so a failure there means the doc and the server disagree.
