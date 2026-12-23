#!/usr/bin/env bash
# Dump the memories database and keep recent dumps only.
# Usage: backup-database.sh [backup-dir]   (KEEP_DAYS overrides the 14-day retention)
# Restore: docker compose exec -T db pg_restore -U claude -d claudemem --clean --if-exists < FILE
set -euo pipefail
umask 077

backup_dir="${1:-$HOME/backups/claude-cloud-mem}"
keep_days="${KEEP_DAYS:-14}"
target="$backup_dir/claudemem-$(date +%Y%m%d-%H%M%S).dump"

cd "$(dirname "$0")/.."
mkdir -p "$backup_dir"
trap 'rm -f "$target.partial"' EXIT

docker compose exec -T db pg_dump -U claude -Fc claudemem > "$target.partial"
# An unreadable dump must never count as a backup.
docker compose exec -T db pg_restore --list < "$target.partial" > /dev/null
mv "$target.partial" "$target"

# Reached only after a good dump, so failures never eat into existing backups.
find "$backup_dir" -maxdepth 1 -type f -name 'claudemem-*.dump' -mtime "+$((keep_days - 1))" -delete
echo "$(date '+%F %T') saved $target ($(du -h "$target" | cut -f1))"
