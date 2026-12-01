This is the server-side code for ChessBox.

## Local development

1. Copy `apps/api/.env.example` to `apps/api/.env` and point `DATABASE_URL` at a local Postgres.
2. `npm install`
3. `npm run db:generate --workspace apps/api` (generates the Prisma client; it is not committed)
4. `npm run dev`

`npm run typecheck` type-checks the API.

## Production (docker compose)

1. Copy `.env.example` to `.env` in the repo root and fill in every value
   (`POSTGRES_PASSWORD`, `JWT_SECRET`, `CORS_ORIGIN`, `DOMAIN`). Compose refuses to start if any is missing.
2. Point `DOMAIN`'s DNS at the server and make sure ports 80 and 443 reach it (Caddy gets a TLS certificate automatically).
3. `docker compose up -d --build`

Startup order: `postgres` (healthy) → `migrate` (runs `prisma migrate deploy`, then exits) → `api` (healthy) → `caddy`.
Only Caddy publishes ports; Postgres and the API are reachable only inside the compose network.

Health check: `GET /health` returns 200 when the API can reach the database, 503 otherwise.
