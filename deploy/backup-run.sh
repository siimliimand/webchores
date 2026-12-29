#!/usr/bin/env bash
# Daily backup + retention for BWA (task 9.12), executed by
# deploy/bwa-backup.service (fired by bwa-backup.timer).
#
# Dump:   pg_dump --format=custom (compressed internally) of $DATABASE_URL,
#         gzipped on disk, integrity-verified (gzip -t + pg_restore --list),
#         then age-ENCRYPTED — final artifact
#         $BACKUP_DIR/bwa-<UTC-timestamp>.dump.gz.age. Encrypted at creation:
#         any copy of the file is automatically safe; decrypt with the age
#         identity (deploy/restore-drill.sh, deploy/README.md §4).
# Keep:   the 30 newest daily dumps PLUS the newest dump of each of the last
#         12 months. Everything else is deleted (the retention glob also
#         matches legacy plaintext .dump.gz files, so pre-age backups keep
#         pruning during the transition).
#
# Requires: age (Ubuntu: sudo apt-get install -y age) and
#           BACKUP_AGE_RECIPIENT (the age recipient public key — generate the
#           keypair with age-keygen; setup steps in deploy/README.md §4).
#
# Source of truth for DATABASE_URL: the shared EnvironmentFile
# (/etc/bwa/bwa.env) — this script requires it to be set.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/bwa}"
RETENTION_DAILY="${RETENTION_DAILY:-30}"
RETENTION_MONTHLY="${RETENTION_MONTHLY:-12}"
# Command prefixes, overridable when the client tools live elsewhere
# (e.g. PG_DUMP='docker exec bwa-pg pg_dump' during a rehearsal).
PG_DUMP="${PG_DUMP:-pg_dump}"
PG_RESTORE="${PG_RESTORE:-pg_restore}"
# Encryption at creation is the contract — refuse to produce a plaintext
# dump (checked FIRST so a missing recipient is the loudest error).
: "${BACKUP_AGE_RECIPIENT:?"BACKUP_AGE_RECIPIENT must be set (the age recipient public key, e.g. age1… — generate with age-keygen, see deploy/README.md §4)"}"
command -v age >/dev/null 2>&1 || {
  echo "[bwa-backup] FATAL: 'age' not found — install it (Ubuntu: sudo apt-get install -y age)" >&2
  exit 1
}
: "${DATABASE_URL:?"DATABASE_URL must be set (EnvironmentFile /etc/bwa/bwa.env)"}"

mkdir -p "$BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump="$BACKUP_DIR/bwa-$stamp.dump.gz"

# Custom format is already zlib-compressed inside; the outer gzip is a cheap
# extra layer that also makes the file transparently `zcat | pg_restore --list`-able.
echo "[bwa-backup] dumping to $dump"
# NOTE: $PG_DUMP / $PG_RESTORE are deliberately UNQUOTED — they are command
# PREFIXES (operator-set, e.g. 'docker exec bwa-pg pg_dump'), so they must
# word-split into the binary + its wrapper args. Never pass untrusted data here.
# Files and list items waiting to be emailed are left out: the privacy policy
# promises they are gone within days, and dumps are kept for months. The tables
# themselves are dumped, so a restore gets them empty.
$PG_DUMP --format=custom --no-owner \
  --exclude-table-data=run_attachments --exclude-table-data=run_change_lines \
  "$DATABASE_URL" | gzip > "$dump"

# Integrity gate BEFORE pruning: never drop old dumps when the new one is bad.
# pg_restore cannot read the .gz directly — decompress to a sibling temp file
# first (inside BACKUP_DIR so binary-wrapper setups see the same path).
gzip -t "$dump"
integrity_tmp="$BACKUP_DIR/.integrity-check.$$"
gzip -dc "$dump" > "$integrity_tmp"
$PG_RESTORE --list "$integrity_tmp" > /dev/null
rm -f "$integrity_tmp"
echo "[bwa-backup] dump verified ($(du -h "$dump" | cut -f1))"

# Encrypt the VERIFIED gz, then remove the plaintext: encrypted at creation
# means any copy of the final artifact is automatically safe to store/ship.
echo "[bwa-backup] encrypting $(basename "$dump")"
if ! age -r "$BACKUP_AGE_RECIPIENT" < "$dump" > "$dump.age"; then
  rm -f "$dump.age" # a partial ciphertext is worse than none
  echo "[bwa-backup] FATAL: age encryption failed — unencrypted dump left at $dump" >&2
  exit 1
fi
rm -f "$dump"
dump="$dump.age"
echo "[bwa-backup] encrypted backup ready: $dump ($(du -h "$dump" | cut -f1))"

# --- Retention -------------------------------------------------------------
# 1. Always keep the $RETENTION_DAILY newest dumps.
# 2. From the remainder, additionally keep the NEWEST dump per month for the
#    last $RETENTION_MONTHLY months (month of the UTC timestamp in the name).
# 3. Delete the rest.
shopt -s nullglob
files=()
# .gz* matches both the encrypted .dump.gz.age artifacts and legacy plaintext
# .dump.gz files (pre-age), so those keep pruning during the transition. The
# month slicing below still works: names keep the bwa-YYYYMMDD… shape.
for f in "$BACKUP_DIR"/bwa-*.dump.gz*; do
  [[ -f "$f" ]] && files+=("$f")
done
shopt -u nullglob

if [[ "${#files[@]}" -gt 0 ]]; then
  # Newest first (timestamp sort on the name; filenames are UTC-stamped).
  mapfile -t newest < <(printf '%s\n' "${files[@]}" | sort -r)

  keep=()
  for ((i = 0; i < RETENTION_DAILY && i < ${#newest[@]}; i++)); do
    keep+=("${newest[i]}")
  done

  # From the remainder: the NEWEST dump of each of the last 12 distinct
  # months (RETENTION_MONTHLY) — older months' representatives are deleted,
  # so monthly keeps can never grow past the cap.
  declare -A months_seen=()
  monthly_kept=0
  for ((i = RETENTION_DAILY; i < ${#newest[@]}; i++)); do
    f="${newest[i]}"
    month="$(basename "$f" | cut -c5-13)" # bwa-YYYYMMDD… → YYYYMMDD → YYYYMM
    month="${month:0:6}"
    if [[ -z "${months_seen[$month]:-}" && "$monthly_kept" -lt "$RETENTION_MONTHLY" ]]; then
      months_seen[$month]=1
      keep+=("$f")
      monthly_kept=$((monthly_kept + 1))
    fi
  done

  declare -A keep_set=()
  for f in "${keep[@]}"; do keep_set["$f"]=1; done

  removed=0
  for f in "${files[@]}"; do
    if [[ -z "${keep_set[$f]:-}" ]]; then
      rm -f -- "$f"
      removed=$((removed + 1))
    fi
  done
  echo "[bwa-backup] retention: kept ${#keep[@]} ($RETENTION_DAILY daily + $monthly_kept monthly), removed $removed (of ${#files[@]})"
fi
echo "[bwa-backup] done"
