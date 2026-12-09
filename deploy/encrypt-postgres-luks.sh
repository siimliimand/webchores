#!/usr/bin/env bash
# encrypt-postgres-luks.sh — LUKS2-encrypt the BWA Postgres data at rest
# (decision-log 010 item 2, design decision 4). PRIVILEGED: run with sudo in
# a maintenance window. Runbook: deploy/README.md §8.
#
# WHAT IT DOES (expected downtime: a few minutes — one rsync of the Postgres
# data directory while the container is stopped):
#   1. generate a root-only keyfile  (/etc/bwa/luks-bwa-pgdata.key)
#   2. create a file-backed container (/var/lib/bwa/pgdata.img, default 20G),
#      LUKS2-format it, and back up the LUKS header
#   3. open it as /dev/mapper/bwa-pgdata-luks + mkfs.ext4
#   4. crypttab entry → systemd unlocks it at boot from the keyfile (the
#      loop device for the image file is attached automatically)
#   5. fstab entry with x-systemd.before=docker.service → mounted BEFORE
#      Docker starts, so the bind target exists before any container
#   6. stop bwa-postgres → rsync the bwa-pgdata volume data onto the new fs
#      → bind-mount the encrypted dir over the volume path → verify with
#      findmnt → drop the staging copy → start bwa-postgres, wait for
#      pg_isready
#
# THREAT MODEL (honest): protects DISPOSED DISKS and stray snapshots/volume
# leaks — the at-rest bytes are unreadable without the LUKS key. Does NOT
# protect a compromised live host (after unlock the fs is plain ext4 to
# root), and the keyfile necessarily sits on the same disk (that is what
# crypttab boot unlock means). Full-disk LUKS would need a re-provision;
# this is the pragmatic file-backed variant for the running pilot host.
#
# PREREQUISITES
#   - Ubuntu 24.04, run as root, with cryptsetup + rsync installed
#     (sudo apt-get install -y cryptsetup rsync)
#   - Docker container bwa-postgres exists (this script stops/starts it;
#     PagePocket on the same box is unaffected)
#   - free space ≥ 1.2 × SIZE on the filesystem holding /var/lib/bwa
#     (preflight-checked before anything is touched)
#   - a maintenance window
#
# ROLLBACK (printed again by the on-error trap): the original volume data is
# NEVER deleted — rsync copies, and the original stays under the volume
# mountpoint (shadowed by the bind) until you remove it by hand.
#   Manual rollback, back on the original data:
#     umount /var/lib/docker/volumes/bwa-pgdata/_data 2>/dev/null  # the bind
#     docker start bwa-postgres
#   Full teardown of the LUKS volume: umount /var/lib/bwa/pgdata-luks;
#   cryptsetup close bwa-pgdata-luks; remove the added /etc/crypttab and
#   /etc/fstab lines; and ONLY THEN rm /var/lib/bwa/pgdata.img
#   /etc/bwa/luks-bwa-pgdata.key /etc/bwa/luks-header-bwa-pgdata.img
#   (after that, the data on the image is gone for good).
#
# Usage: sudo ./encrypt-postgres-luks.sh [SIZE] [--yes]
#   SIZE   container size in whole GiB, e.g. 20G (default 20G; env SIZE=…
#          works too — must look like NNNG, the free-space math needs a number)
#   --yes  skip the typed confirmation (the plan is printed either way)
set -euo pipefail

die() { printf '[luks] FATAL: %s\n' "$*" >&2; exit 1; }

CONTAINER="${CONTAINER:-bwa-postgres}"
VOLUME="${VOLUME:-bwa-pgdata}"
IMG=/var/lib/bwa/pgdata.img
KEY=/etc/bwa/luks-bwa-pgdata.key
HEADER_BAK=/etc/bwa/luks-header-bwa-pgdata.img
MAPPER=bwa-pgdata-luks
MAPPER_DEV="/dev/mapper/$MAPPER"
LUKS_MNT=/var/lib/bwa/pgdata-luks
STAGING=/var/lib/bwa/pgdata-staging

consent=0
size_arg=""
for arg in "$@"; do
  if [[ "$arg" == "--yes" ]]; then consent=1; else size_arg="$arg"; fi
done
SIZE="${SIZE:-${size_arg:-20G}}"
[[ "$SIZE" =~ ^[0-9]+G$ ]] || die "SIZE must be whole GiB like 20G (the free-space preflight needs a number) — got '$SIZE'"

step="(startup)"
do_step() { step="$1"; echo "[luks] → $1"; }
on_error() {
  local exit_code=$?
  printf '[luks] ERROR: step "%s" failed (exit %d)\n' "$step" "$exit_code" >&2
  cat >&2 <<'EOF'
[luks] MANUAL ROLLBACK (original volume data is UNTOUCHED — rsync copied, never moved):
[luks]   1. umount /var/lib/docker/volumes/bwa-pgdata/_data 2>/dev/null  # remove the bind
[luks]   2. umount /var/lib/bwa/pgdata-luks 2>/dev/null                  # the LUKS fs
[luks]   3. cryptsetup close bwa-pgdata-luks 2>/dev/null
[luks]   4. remove ONLY the bwa-pgdata-luks lines this script appended from
[luks]      /etc/crypttab and /etc/fstab (sudoedit)
[luks]   5. docker start bwa-postgres      # serves the original data again
[luks] Abandoning entirely: then rm /var/lib/bwa/pgdata.img
[luks] /etc/bwa/luks-bwa-pgdata.key /etc/bwa/luks-header-bwa-pgdata.img
EOF
  exit "$exit_code"
}
trap on_error ERR

echo "[luks] Plan: LUKS2 file-backed volume $IMG ($SIZE) → /dev/mapper/$MAPPER, the"
echo "[luks] '$VOLUME' docker volume's data moved onto it and bind-mounted over the"
echo "[luks] volume path; $CONTAINER stops for the move and restarts after."
echo "[luks] crypttab (boot unlock) + fstab (mount before Docker) entries are appended."
if [[ "$consent" -ne 1 ]]; then
  read -r -p "[luks] Continue? Type YES: " reply \
    || die "no interactive input available — pass --yes for scripted runs"
  [[ "$reply" == "YES" ]] || die "aborted by the user (nothing has been touched)"
fi

# --- preflight: fail BEFORE touching anything --------------------------------
do_step "preflight"
[[ "$(id -u)" -eq 0 ]] || die "must run as root (sudo): LUKS, mounts and crypttab/fstab are privileged operations"
command -v cryptsetup >/dev/null 2>&1 || die "cryptsetup not found (sudo apt-get install -y cryptsetup)"
command -v rsync >/dev/null 2>&1 || die "rsync not found (sudo apt-get install -y rsync)"
command -v docker >/dev/null 2>&1 || die "docker not found"
docker volume inspect "$VOLUME" >/dev/null 2>&1 || die "docker volume '$VOLUME' not found — is this the BWA host?"
docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER" \
  || die "docker container '$CONTAINER' not found"
[[ ! -e "$IMG" ]] || die "$IMG already exists — refusing to overwrite (roll back a previous run first: header comment)"
[[ ! -e "$MAPPER_DEV" ]] || die "$MAPPER_DEV is already open — a previous run is half-done; roll back first (header comment)"
if grep -qs "^$MAPPER[[:space:]]" /etc/crypttab; then
  die "$MAPPER already has a /etc/crypttab line — idempotence guard (roll back first)"
fi
if grep -qs "^$MAPPER_DEV[[:space:]]" /etc/fstab; then
  die "$MAPPER_DEV already has a /etc/fstab line — idempotence guard (roll back first)"
fi
if grep -qs "^$LUKS_MNT[[:space:]]" /etc/fstab; then
  die "$LUKS_MNT already has a /etc/fstab line — idempotence guard (roll back first)"
fi
mkdir -p /var/lib/bwa # df needs the path to exist
avail_gb="$(df -BG --output=avail /var/lib/bwa | tail -n1 | tr -dc '0-9')"
need_gb=$(( (${SIZE%G} * 12 + 9) / 10 )) # ≥ 1.2 × SIZE, rounded up
[[ "$avail_gb" -ge "$need_gb" ]] || die "only ${avail_gb}G free on the fs holding /var/lib/bwa — need ≥ ${need_gb}G (1.2 × $SIZE)"
echo "[luks] preflight OK (${avail_gb}G free, need ≥ ${need_gb}G)"

# --- the steps ---------------------------------------------------------------
do_step "1/9 create /var/lib/bwa (mode 700)"
mkdir -p /var/lib/bwa
chmod 700 /var/lib/bwa

do_step "2/9 keyfile $KEY (root-only — crypttab boot unlock reads it)"
[[ ! -e "$KEY" ]] || die "$KEY already exists — refusing to overwrite a LUKS keyfile"
dd if=/dev/urandom of="$KEY" bs=4096 count=1 status=none
chmod 600 "$KEY"
chown root:root "$KEY"

do_step "3/9 container file $IMG ($SIZE)"
truncate -s "$SIZE" "$IMG"

do_step "4/9 LUKS2 format + header backup"
# --batch-mode skips the interactive "THIS WILL OVERWRITE" prompt (the
# preflight already proved the file does not exist).
cryptsetup luksFormat --type luks2 --batch-mode --key-file "$KEY" "$IMG"
# Without the header backup a destroyed LUKS header means the data is gone
# even WITH the key — treat this file like the key itself.
cryptsetup luksHeaderBackup "$IMG" --header-backup-file "$HEADER_BAK"
chmod 600 "$HEADER_BAK"
chown root:root "$HEADER_BAK"

do_step "5/9 open $MAPPER + mkfs.ext4"
cryptsetup open --key-file "$KEY" "$IMG" "$MAPPER"
mkfs.ext4 "$MAPPER_DEV"

do_step "6/9 crypttab + fstab entries (boot unlock; mount before Docker)"
# systemd's cryptsetup generator attaches the loop device for the image file
# and unlocks from the keyfile automatically at boot.
printf '%s\n' "$MAPPER $IMG $KEY luks" >> /etc/crypttab
# x-systemd.before=docker.service guarantees this fs is mounted before Docker
# starts — so the bind target below exists before any container needs it.
printf '%s\n' "$MAPPER_DEV $LUKS_MNT ext4 defaults,nofail,x-systemd.before=docker.service 0 2" >> /etc/fstab

do_step "7/9 move the data (stop → stage → mount → copy → bind → verify → drop staging)"
docker stop "$CONTAINER"
vol_path="$(docker volume inspect "$VOLUME" --format '{{.Mountpoint}}')"
echo "[luks] volume path: $vol_path"
rsync -aHAX "$vol_path"/ "$STAGING"/
mkdir -p "$LUKS_MNT"
mount "$MAPPER_DEV" "$LUKS_MNT"
rsync -aHAX "$STAGING"/ "$LUKS_MNT"/
# Bind the encrypted dir over the docker volume path; fstab makes it survive
# reboots, ordered after the LUKS fs and before Docker.
printf '%s\n' "$LUKS_MNT $vol_path none bind,x-systemd.after=$LUKS_MNT,x-systemd.before=docker.service 0 0" >> /etc/fstab
mount --bind "$LUKS_MNT" "$vol_path"
vol_dev="$(findmnt -T "$vol_path" -no SOURCE | tail -n1)"
[[ "$vol_dev" == "$MAPPER_DEV"* ]] || die "verification failed: $vol_path sits on '$vol_dev', expected $MAPPER_DEV"
echo "[luks] verified: $vol_path now served by $vol_dev (the encrypted fs)"
rm -rf "$STAGING" # only AFTER verification — the original is still under the bind

do_step "8/9 start $CONTAINER + wait for readiness"
docker start "$CONTAINER"
ready=0
for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" pg_isready -U "${POSTGRES_USER:-postgres}" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
[[ "$ready" -eq 1 ]] || die "$CONTAINER not ready after ~60 s — check 'docker logs $CONTAINER', roll back if unhappy"
docker exec "$CONTAINER" psql -U "${POSTGRES_USER:-postgres}" -c 'SELECT 1' >/dev/null
echo "[luks] $CONTAINER is up, on the encrypted volume."

do_step "9/9 record"
echo ""
echo "RECORD: date=$(date -u +%Y-%m-%dT%H:%M:%SZ) method='LUKS2 file-backed volume /var/lib/bwa/pgdata.img + keyfile at /etc/bwa/luks-bwa-pgdata.key, crypttab+fstab, bind-mounted over the bwa-pgdata docker volume' result=ENCRYPTED"
cat <<'EOF'

[luks] BEFORE declaring this done:
[luks]   1. run deploy/restore-drill.sh NOW — prove the moved data still restores;
[luks]   2. copy these OFF the host (password manager / separate machine) —
[luks]      a key that lives only on the disk it protects protects nothing:
[luks]        /etc/bwa/luks-bwa-pgdata.key         (LUKS keyfile)
[luks]        /etc/bwa/luks-header-bwa-pgdata.img  (LUKS header backup)
[luks]        /etc/bwa/backup-age.key              (backup age identity)
[luks]   3. REBOOT once, then re-run deploy/verify-disk-encryption.sh — that
[luks]      proves the boot unlock (crypttab) + fstab mount + bind all came
[luks]      up BEFORE Docker. Do not skip this step.
EOF
echo "[luks] done"
