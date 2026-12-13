#!/usr/bin/env bash
# Nightly Postgres backup (D71), run by cron on the Pi: see README, Backups.
# Writes ~/chessbox-backups/chessbox-YYYYMMDD.sql.gz and keeps the last 7 days.
# No password here: pg_dump runs inside the postgres container as its local user.
set -euo pipefail
# dumps hold every email and password hash: owner-only files (600) and folders (700)
umask 077

# cron starts in $HOME, and compose needs to find docker-compose.yml and the .env
cd "$(dirname "$0")/.."

backups="$HOME/chessbox-backups"
mkdir -p "$backups"
out="$backups/chessbox-$(date +%Y%m%d).sql.gz"

# dump to .tmp and rename only if the whole pipeline worked, so a failed dump never
# replaces a good file or counts as a backup
trap 'rm -f "$out.tmp"' EXIT
docker compose --env-file ./apps/api/.env exec -T postgres pg_dump -U chessbox chessbox | gzip > "$out.tmp"
mv "$out.tmp" "$out"

find "$backups" -name 'chessbox-*.sql.gz' -mtime +6 -delete
echo "$(date '+%F %T') backed up to $out ($(du -h "$out" | cut -f1))"
