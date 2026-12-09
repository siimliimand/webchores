#!/usr/bin/env bash
# Restore drill for BWA (task 9.12, decision-log 004): proves the backups
# actually restore. Runs on the VM (or anywhere the pg client tools reach the
# server). NEVER touches the live database — everything happens in a scratch
# database on the SAME Postgres server (or wherever DATABASE_URL points).
#
# Steps:
#   1. pick the newest backup in $BACKUP_DIR (age-encrypted .dump.gz.age
#      preferred; a legacy plaintext .dump.gz still works, with a warning)
#   2. decrypt (age) / decompress, then `pg_restore --list` integrity check
#      (a truncated archive fails here)
#   3. create scratch database  bwa_drill_<UTC-timestamp>
#   4. pg_restore the backup into it (--no-owner --no-privileges)
#   5. migrator check: drizzle.__drizzle_migrations row count ==
#      number of committed *.sql files in $MIGRATIONS_DIR
#   6. sanity: every known table exists (auth + app + pgboss), print row counts
#   7. drop the scratch database, print PASS/FAIL summary
#
# Exit codes: 0 = PASS, 1 = FAIL, 2 = bad usage/environment.
#
# Environment:
#   DATABASE_URL   (required) connection string used by pg_dump/pg_restore/psql
#                  — from wherever THOSE BINARIES RUN (see overrides below).
#   BACKUP_DIR     default /var/backups/bwa
#   BACKUP_AGE_IDENTITY default /etc/bwa/backup-age.key — the age identity used
#                  to DECRYPT .dump.gz.age backups (must be readable by the user
#                  running the drill; keypair setup: deploy/README.md §4).
#   MIGRATIONS_DIR default: sibling apps/backend/drizzle of this script, else
#                  /opt/bwa/apps/backend/drizzle
#   PG_RESTORE     default `pg_restore` the tools elsewhere (e.g.
#   PSQL           default `psql`     'docker exec bwa-postgres-dev pg_dump')
#   SCRATCH_DB     default bwa_drill_<ts>; KEEP_SCRATCH=1 keeps it for debugging.
set -uo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/bwa}"
PG_RESTORE="${PG_RESTORE:-pg_restore}"
PSQL="${PSQL:-psql}"
DRILL_TS="$(date -u +%Y%m%dT%H%M%SZ)"
SCRATCH_DB="${SCRATCH_DB:-bwa_drill_${DRILL_TS}}"
KEEP_SCRATCH="${KEEP_SCRATCH:-0}"

failures=0
say()  { printf '[drill] %s\n' "$*"; }
pass() { printf '[drill] PASS  %s\n' "$*"; }
fail() { printf '[drill] FAIL  %s\n' "$*" >&2; failures=$((failures + 1)); }
die()  { printf '[drill] FATAL %s\n' "$*" >&2; exit 2; }

[[ -n "${DATABASE_URL:-}" ]] || die "DATABASE_URL is not set (source /etc/bwa/bwa.env or export it)"

# Default migrations dir: repo-relative when the script runs from a checkout.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$(ls -d "$script_dir/../apps/backend/drizzle" 2>/dev/null || echo /opt/bwa/apps/backend/drizzle)}"

# --- 0. prerequisites (the drill RESTORES — it never dumps) -----------------
command -v "${PG_RESTORE%% *}" >/dev/null 2>&1 || die "pg_restore not found (set PG_RESTORE=…)"
command -v "${PSQL%% *}" >/dev/null 2>&1 || die "psql not found (set PSQL=…)"

say "backup dir: $BACKUP_DIR"
say "migrations dir: $MIGRATIONS_DIR"
say "scratch database: $SCRATCH_DB"

# --- 1. newest backup (age-encrypted preferred; legacy plaintext tolerated) --
latest="$(ls -1t "$BACKUP_DIR"/bwa-*.dump.gz.age 2>/dev/null | head -n 1 || true)"
if [[ -z "$latest" ]]; then
  latest="$(ls -1t "$BACKUP_DIR"/bwa-*.dump.gz 2>/dev/null | head -n 1 || true)"
  [[ -n "$latest" ]] && say "WARNING: plaintext legacy backup (pre-age): $latest"
fi
[[ -n "$latest" ]] || die "no bwa-*.dump.gz.age (nor legacy bwa-*.dump.gz) in $BACKUP_DIR — run backup-run.sh first (or set BACKUP_DIR)"
say "backup: $latest"

# --- 2. archive integrity (pg_restore --list must read the whole TOC) -------
# pg_restore can read neither .gz nor .age: materialize the PLAIN archive in
# BACKUP_DIR (shared-path safe for binary-wrapper setups) and work from that
# throughout. For .age backups the pipeline is decrypt THEN decompress —
# `age --decrypt` yields the original gzip stream, and pg_restore needs the
# uncompressed archive. Plaintext exists only as this one temp file.
decompressed="$BACKUP_DIR/.drill-decompressed-$DRILL_TS"
age_identity=""
if [[ "$latest" == *.age ]]; then
  age_identity="${BACKUP_AGE_IDENTITY:-/etc/bwa/backup-age.key}"
  command -v age >/dev/null 2>&1 \
    || die "the newest backup is age-encrypted but 'age' is not installed (Ubuntu: sudo apt-get install -y age)"
  [[ -r "$age_identity" ]] \
    || die "age identity missing/unreadable: $age_identity (set BACKUP_AGE_IDENTITY to the keyfile path — default /etc/bwa/backup-age.key; setup: deploy/README.md §4)"
  say "decrypting with identity: $age_identity"
fi
# Writes the plain pg_restore archive to stdout (decrypt → decompress for .age).
unpack_backup() {
  if [[ -n "$age_identity" ]]; then
    age --decrypt -i "$age_identity" < "$latest" | gzip -dc
  else
    gzip -dc < "$latest"
  fi
}
if unpack_backup > "$decompressed" && $PG_RESTORE --list "$decompressed" > /tmp/bwa-drill-toc.$$ 2>/tmp/bwa-drill-listerr.$$; then
  entries="$(grep -c '^[0-9].*;' /tmp/bwa-drill-toc.$$ || true)"
  pass "archive integrity: readable TOC ($entries catalog entries)"
else
  fail "archive integrity: decrypt/decompress or pg_restore --list failed: $(tail -n1 /tmp/bwa-drill-listerr.$$)"
  rm -f /tmp/bwa-drill-toc.$$ /tmp/bwa-drill-listerr.$$
  say "SUMMARY: FAIL (unusable backup — nothing else to check)"
  exit 1
fi
rm -f /tmp/bwa-drill-toc.$$ /tmp/bwa-drill-listerr.$$

# --- 3. scratch database ----------------------------------------------------
# Same server, maintenance database, keeping any ?sslmode=… suffix.
base_url="${DATABASE_URL%%\?*}"
query="${DATABASE_URL##*\?}"
admin_url="${base_url%/*}/postgres"
[[ -n "$query" && "$query" != "$DATABASE_URL" ]] && admin_url+="?$query"
if $PSQL "$admin_url" -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" && \
   $PSQL "$admin_url" -v ON_ERROR_STOP=1 -qc "CREATE DATABASE \"$SCRATCH_DB\""; then
  pass "scratch database created"
else
  fail "could not create scratch database $SCRATCH_DB"
  say "SUMMARY: FAIL"
  exit 1
fi

scratch_url="${base_url%/*}/$SCRATCH_DB"
[[ -n "$query" && "$query" != "$DATABASE_URL" ]] && scratch_url+="?$query"

cleanup() {
  rm -f "$decompressed"
  if [[ "$KEEP_SCRATCH" == "1" ]]; then
    say "KEEP_SCRATCH=1 — scratch database $SCRATCH_DB left in place"
  else
    $PSQL "$admin_url" -qc "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" >/dev/null 2>&1 \
      && pass "scratch database dropped" \
      || fail "scratch database drop failed (drop \"$SCRATCH_DB\" manually)"
  fi
}
# ONE exit trap for everything (a second trap would replace, not append).
trap cleanup EXIT

# --- 4. restore (from the decompressed archive — see step 2) ----------------
if $PG_RESTORE --no-owner --no-privileges --exit-on-error -d "$scratch_url" "$decompressed" > /tmp/bwa-drill-restore.$$ 2>&1; then
  pass "pg_restore completed"
else
  fail "pg_restore failed: $(tail -n1 /tmp/bwa-drill-restore.$$)"
  rm -f /tmp/bwa-drill-restore.$$
  say "SUMMARY: FAIL"
  exit 1
fi
rm -f /tmp/bwa-drill-restore.$$

# --- 5. migrator check ------------------------------------------------------
psql_scalar() { $PSQL "$scratch_url" -tAqc "$1"; }

if [[ -d "$MIGRATIONS_DIR" ]]; then
  applied="$(psql_scalar 'SELECT count(*) FROM drizzle.__drizzle_migrations' || echo UNAVAILABLE)"
  expected_sql="$(find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')"
  if [[ "$applied" == "UNAVAILABLE" ]]; then
    fail "migrations: drizzle.__drizzle_migrations is missing — the restore lost migration state"
  elif [[ "$applied" == "$expected_sql" ]]; then
    pass "migrator check: $applied applied == $expected_sql committed migrations"
  else
    fail "migrator check: $applied applied != $expected_sql committed migrations ($MIGRATIONS_DIR)"
  fi
else
  say "migrator check SKIPPED (no migrations dir at $MIGRATIONS_DIR)"
fi

# --- 6. known tables + row counts -------------------------------------------
KNOWN_TABLES=(
  '"user"' session account verification two_factor            # Better Auth (schema/auth.ts)
  devices pairing_codes workflows workflow_versions           # product tables (schema/app.ts)
  device_workflow_approvals runs step_logs
  schedule_registrations expected_runs email_log
)
missing=0
for table in "${KNOWN_TABLES[@]}"; do
  if [[ "$(psql_scalar "SELECT to_regclass('public.$table')")" == "" ]]; then
    fail "table public.$table is MISSING from the restore"
    missing=$((missing + 1))
  fi
done
[[ "$missing" -eq 0 ]] && pass "tables: ${#KNOWN_TABLES[@]}/${#KNOWN_TABLES[@]} known tables present"

if [[ "$(psql_scalar "SELECT to_regclass('pgboss.job')")" == "" ]]; then
  fail "pgboss schema missing — job queues/chedules did not survive the backup"
else
  pgboss_jobs="$(psql_scalar 'SELECT count(*) FROM pgboss.job' || echo '?')"
  pass "pgboss schema present (job rows at restore time: $pgboss_jobs)"
fi

counts_query=""
for table in "user" devices workflows runs step_logs expected_runs email_log; do
  counts_query+="SELECT '$table' AS t, count(*) FROM public.\"$table\" UNION ALL "
done
counts_query="${counts_query%UNION ALL }ORDER BY t"
say "row counts (restored data):"
$PSQL "$scratch_url" -qc "$counts_query" || fail "row-count queries failed"

# --- 7. verdict -------------------------------------------------------------
if [[ "$failures" -eq 0 ]]; then
  say "SUMMARY: PASS — the backup restores into a usable database"
  exit 0
else
  say "SUMMARY: FAIL — $failures check(s) failed (see FAIL lines above)"
  exit 1
fi
