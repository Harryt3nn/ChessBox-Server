# R5 server handover: tunnel, 30-day logs, backups (rewritten 2026-12-12, baseline `main@95ce993`)

For whoever builds R5's server side in `ChessBox-Server` (submodule `vendor/chessbox-server`).
**Baseline:** server `main@95ce993` ("ADD: final"). 134 tests pass there. The Pi still runs `0be836e`.
Decisions: **D73** (tunnel replaces the merged Caddy), **D69** (real IP), **D70** (logs), **D71** (backups) in `decisions.md`.
Work on a branch **`r5-tunnel`** (not `main`): tests for every change, `npm test` + `npm run typecheck` in `apps/api` before and after, push the branch, **stop**. Claude reviews, Harry merges and rebuilds the Pi.
Never open any `.env` file. New variable names go in `.env.example` and the README only.

## 0. Already done on `95ce993`: keep it
- `TRUST_PROXY=true` trusts exactly one hop (`app.ts`, `hop === 0`). Behind cloudflared that hop is cloudflared, and `req.ip` becomes the last `X-Forwarded-For` entry, which Cloudflare appended. **Don't change this.**
- API port `expose: 3001` only (not published), the `migrate` service, healthchecks, and the D74 fixes.

## 1. Swap Caddy for cloudflared (D73)
- `docker-compose.yml`: delete the `caddy` service and the `caddy_data` / `caddy_config` volumes. Add:
  ```yaml
  cloudflared:
    image: cloudflare/cloudflared:<pinned version, not latest>
    restart: unless-stopped
    command: tunnel --no-autoupdate run
    environment:
      TUNNEL_TOKEN: ${TUNNEL_TOKEN:?TUNNEL_TOKEN is required}
    depends_on:
      api:
        condition: service_healthy
  ```
- `api`: `CORS_ORIGINS: ${CORS_ORIGINS:-null,http://localhost:3000}` (the dev app calls from `localhost:3000`).
- Delete `Caddyfile`. Drop `DOMAIN` from `.env.example` and add `TUNNEL_TOKEN=` with a one-line comment.
- Check: `docker compose config` parses with dummy values.

## 2. Test the trusted hop (D69)
`security/http.test.ts` only covers `TRUST_PROXY` off. Add, using `inject` with `remoteAddress` and an app built with trust on:
- `X-Forwarded-For: 6.6.6.6, 1.2.3.4` from the trusted peer → limits key on `1.2.3.4` (the spoofed left entry is ignored).
- Two different real IPs behind the same peer don't share a login limit.

## 3. Logs to journald (D70)
- One YAML anchor applied to every service: `logging: { driver: journald, options: { tag: "chessbox-{{.Name}}" } }`.

## 4. Backups (D71)
- New `scripts/backup-db.sh` (repo root), `set -euo pipefail`. `cd` to the repo first, so cron can find the compose file.
  - `docker compose --env-file ./apps/api/.env exec -T postgres pg_dump -U chessbox chessbox | gzip > ~/chessbox-backups/chessbox-$(date +%Y%m%d).sql.gz.tmp`, then `mv` it to drop `.tmp` **only if the dump succeeded**.
  - `find ~/chessbox-backups -name 'chessbox-*.sql.gz' -mtime +6 -delete` (keeps 7 days).
- No password in the script: `pg_dump` runs inside the postgres container.

## 5. Docs in the server repo
- README: replace the Caddy and "ports 80/443" text with the tunnel. Add the backup cron line, a restore command (into a scratch database) and journald retention.
- `BEFORE_DEPLOY.md`: the same swap. Remove port forwarding, the DNS A record and Let's Encrypt. Add the tunnel steps below.

## Harry's steps on the Pi (after merge)
1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → create a tunnel (Docker) → copy the token → public hostname `api.harrytennant.dev` → service `http://api:3001`.
2. Add `TUNNEL_TOKEN=<token>` to `~/chessbox-server/apps/api/.env` yourself (`nano`).
3. `sudo nano /etc/systemd/journald.conf` → under `[Journal]`: `Storage=persistent`, `MaxRetentionSec=30day`, `MaxFileSec=1day` → `sudo systemctl restart systemd-journald`.
4. `cd ~/chessbox-server && git pull && docker compose --env-file ./apps/api/.env up -d --build`, then `docker compose --env-file ./apps/api/.env ps`: postgres and api **healthy**, migrate **exited (0)**, cloudflared **running**. `logs migrate` should list `normalize_emails`. If it skipped rows, run the duplicate-email query in `BEFORE_DEPLOY.md`.
5. `mkdir -p ~/chessbox-backups && crontab -e` → `0 3 * * * /home/harryt3nn/chessbox-server/scripts/backup-db.sh >> /home/harryt3nn/chessbox-backups/backup.log 2>&1`. Run the script once by hand, then try the restore.
6. From the PC **with Tailscale off**: `curl -s https://api.harrytennant.dev/health` → `{"status":"ok"}`.
7. **Heads-up:** after step 4 the old `http://100.79.222.16:3001` address stops answering (the port isn't published any more). Dev builds of the desktop stop reaching the server until Claude moves them to the tunnel URL.

## Then the desktop (Claude, after step 6 works)
- `apps/desktop/webpack.plugins.ts:13` default and the dev CSP in `forge.config.ts:40`: Tailscale IP → `https://api.harrytennant.dev` (with `/trpc` in the webpack default).
- ~~Fix F7 (a bare 429 shows "can't reach the server").~~ Moved to 2.0 (D75).
- Bump the submodule pointer as its own commit.
- GitHub repo variable `CHESSBOX_API_URL` = `https://api.harrytennant.dev/trpc`, then R6 (tag `v1.0.0`).
