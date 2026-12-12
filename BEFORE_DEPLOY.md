# Before deploy

A checklist for the first public deployment of the ChessBox API. It comes from the pre-launch scan on 2026-12-01. The code side is done, and what's left is infrastructure and checks that need Docker or the real server.

Tick items off as you go. **Must do** items block going live. **Should do** items can follow soon after.

---

## 1. Must do before going live

### Push the code
- [ ] `git push` (local `main` was 4 commits ahead of `origin/main` at the time of the scan)

### Build the image once locally
Docker Desktop wasn't running during the scan, so the image has never been built from this exact code.
- [ ] Start Docker Desktop
- [ ] From the repo root, with throwaway values:
  ```bash
  POSTGRES_PASSWORD=test JWT_SECRET=$(openssl rand -base64 48) RESEND_API_KEY=test TUNNEL_TOKEN=test docker compose build
  ```
- [ ] Fix anything that fails before touching the server

### Server
- [ ] A host with Docker + the compose plugin installed
- [ ] No port forwarding on the router: the tunnel connects outbound, so nothing needs to reach the host
- [ ] SSH locked down (key-only login, no root login), plus a firewall that allows only 22 inbound

### Cloudflare Tunnel
The domain's DNS must be on Cloudflare. There is no `A` record and no certificate to manage: Cloudflare serves HTTPS.
- [ ] Cloudflare dashboard → Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared → name it → choose **Docker**
- [ ] Copy the token from the `docker run ... --token <token>` command it shows (only the token)
- [ ] Add a **public hostname**: `api.harrytennant.dev` → service **HTTP**, URL `api:3001`
- [ ] Optional: SSL/TLS → Edge Certificates → turn on **HSTS** (Caddy used to send it)

### Config: `apps/api/.env` on the server
Copy from `.env.example`, then (edit it yourself with `nano`):
- [ ] `POSTGRES_PASSWORD`: a long random string
- [ ] `JWT_SECRET`: **at least 32 characters** (the API won't start otherwise):
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- [ ] `RESEND_API_KEY`: from the Resend dashboard
- [ ] `TUNNEL_TOKEN`: the token from above
- [ ] `CORS_ORIGINS`: leave as `null,http://localhost:3000` (the packaged Electron app and dev builds). Add any web origin that will call the API
- [ ] Store both secrets in a password manager. Losing `JWT_SECRET` signs everyone out, and losing `POSTGRES_PASSWORD` locks you out of the database
- [ ] Confirm `.env` is **not** committed: `git status` should not list it

### Start it
- [ ] Journald keeps 30 days: `sudo nano /etc/systemd/journald.conf`, under `[Journal]` set `Storage=persistent`, `MaxRetentionSec=30day`, `MaxFileSec=1day`, then `sudo systemctl restart systemd-journald`
- [ ] `docker compose --env-file ./apps/api/.env up --build -d`
- [ ] `docker compose --env-file ./apps/api/.env ps`: `postgres` and `api` show **healthy**, `migrate` shows **exited (0)**, and `cloudflared` is **running**
- [ ] The tunnel shows **Healthy** in the Cloudflare dashboard
- [ ] `docker compose --env-file ./apps/api/.env logs migrate` shows the migrations applied, including `20261201120000_normalize_emails`
- [ ] If the email migration skipped any rows (two accounts whose emails differ only by case), decide by hand which to keep:
  ```bash
  docker compose --env-file ./apps/api/.env exec postgres psql -U chessbox -d chessbox -c \
    "SELECT lower(email), count(*) FROM \"User\" GROUP BY 1 HAVING count(*) > 1;"
  ```

### Smoke test from your own machine (with Tailscale off)
- [ ] `curl -s https://api.harrytennant.dev/health` → `{"status":"ok"}`, with a valid certificate (no `-k` needed)
- [ ] `curl http://100.79.222.16:3001/health` **fails** (the API port is no longer published, even on Tailscale)
- [ ] Nothing answers on 5432 from outside (Postgres must not be reachable)
- [ ] Point the desktop app at `https://api.harrytennant.dev/trpc`, then register, log in, link Lichess and Chess.com, change password, and log in again
- [ ] Repeat a wrong-password login 11 times and check that the app shows the "Too many attempts" message

### Frontend
Work through `FRONTEND_CHANGES.md` in the client repo:
- [ ] Configurable API URL (prod = `https://api.harrytennant.dev/trpc`)
- [ ] `httpBatchLink({ maxItems: 10 })`
- [ ] Show `TOO_MANY_REQUESTS` messages as-is, with no auto-retry
- [ ] After `user.changePassword`, store the returned token
- [ ] Connectivity check uses `GET /health`
- [ ] Mirror the shared schema change (`emailSchema` trims and lowercases)

---

## 2. Should do soon after

### Backups
`scripts/backup-db.sh` dumps the database to `~/chessbox-backups` and keeps 7 days (README, Backups).
- [ ] `mkdir -p ~/chessbox-backups && crontab -e`, then add:
  ```
  0 3 * * * /home/harryt3nn/chessbox-server/scripts/backup-db.sh >> /home/harryt3nn/chessbox-backups/backup.log 2>&1
  ```
- [ ] Run the script once by hand and check a `.sql.gz` appears
- [ ] **Test a restore once** into a scratch database (commands in the README)
- [ ] Copy `~/chessbox-backups` off the Pi now and then (another machine or cloud storage)

### Monitoring
- [ ] An uptime monitor on `https://api.harrytennant.dev/health` (e.g. UptimeRobot, free), alerting by email
- [ ] Know how to read logs: `journalctl -t chessbox-chessbox-server-api-1 -f` (30 days kept)

### Updates
- [ ] Pin `postgres:16` to e.g. `postgres:16.x` in `docker-compose.yml` so a restart can't silently upgrade it (`cloudflared` is already pinned; bump it now and then)
- [ ] Run `npm audit --omit=dev` monthly. The known, accepted advisory is `effect` (in the Prisma CLI config loader, migrate-time only, and the fix is a Prisma 6 downgrade)
- [ ] Turn on unattended OS security updates on the host

### Account features (UK GDPR)
- [ ] A way for users to delete their account. At minimum, a contact address in the app and a manual process:
  ```sql
  DELETE FROM "User" WHERE username = '...';
  ```
- [ ] A short privacy notice in the app covering what's stored (email, username, password hash, linked chess usernames) and why

---

## 3. Known limits (accepted for MVP, revisit later)

| Limit | Why it's OK for now | Fix when it matters |
|---|---|---|
| Password hashing blocks the event loop (~0.25 s per check, more on a Pi) | Per-IP caps stop a single attacker; a botnet could still overload it | Run Argon2 on worker threads with a bounded queue |
| Rate limits are in memory and reset on restart | One API process | Redis-backed limiter if you run more than one instance |
| Sign-up says whether an email or username is taken | Normal for most apps; sign-up is limited to 5/hour per IP | Generic message plus email confirmation |
| No password reset or email verification | No email sending yet | Add an email provider, then reset and verify flows |
| A deleted user's token still reaches procedures (they answer `NOT_FOUND`) | The desktop app signs out on `NOT_FOUND` | Treat a missing user as `UNAUTHORIZED` in `userIdFromHeader` |
| The image installs dev dependencies and runs via `tsx` | Simpler build, same behaviour | Multi-stage build that compiles to JS and installs prod dependencies only |

---

## Rolling back
- Code: `git checkout <previous-commit> && docker compose --env-file ./apps/api/.env up --build -d`
- Database: migrations only move forward. To undo one, restore the last backup taken before the deploy (which is another reason to set up backups first)
