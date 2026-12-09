#!/usr/bin/env bash
# verify-disk-encryption.sh — BWA production VPS disk-encryption state
# (decision-log 010 item 2: "verify the VPS disk encryption state and record
# the method and result").
#
# READ-ONLY facts gatherer — lsblk / findmnt / docker volume inspect only; no
# sudo required (docker works for a user in the docker group, e.g. `siim`).
# It resolves the device chain that ACTUALLY holds the bwa-pgdata Docker
# volume (bind mounts stack — findmnt walks the chain) and classifies:
#   ENCRYPTED      crypto_LUKS present in the device chain (a dm device)
#   NOT-ENCRYPTED  plain ext4 (or similar) directly on a non-dm device
# and prints a paste-ready RECORD line for docs/decision-log.md entry 012.
# It REPORTS, it does not gate: exit 0 in both states (creating the
# encryption is deploy/encrypt-postgres-luks.sh's job — runbook §8).
set -euo pipefail

say() { printf '%s\n' "$*"; }
VOLUME="${VOLUME:-bwa-pgdata}"

say "== lsblk -f (all block devices + filesystems) =="
lsblk -f

say ""
say "== docker volume '$VOLUME' =="
mountpoint="$(docker volume inspect "$VOLUME" --format '{{.Mountpoint}}' 2>/dev/null)" || {
  say "docker volume '$VOLUME' not found — is this the BWA host, and is the user in the docker group?"
  say ""
  say "RECORD: date=$(date -u +%Y-%m-%dT%H:%M:%SZ) method='lsblk -f + findmnt on the bwa-pgdata volume path' result=UNKNOWN"
  exit 0
}
say "mountpoint: $mountpoint"

say ""
say "== findmnt -T '$mountpoint' (the mount chain holding the database) =="
findmnt -T "$mountpoint" || say "findmnt: no mount found for $mountpoint"

# The real device behind the path: last row of the chain (bind mounts stack
# on top), stripping the bind sub-path — "/dev/sda1[/var/…]" → "/dev/sda1".
source_dev="$(findmnt -T "$mountpoint" -no SOURCE 2>/dev/null | tail -n 1 || true)"
source_dev="${source_dev%%\[*}"
fstype="$(findmnt -T "$mountpoint" -no FSTYPE 2>/dev/null | tail -n 1 || true)"

say ""
if [[ -z "$source_dev" ]]; then
  say "== device chain: could not resolve the backing device for $mountpoint =="
  result=UNKNOWN
else
  say "== device chain for $source_dev (lsblk -s: the device + its ancestors) =="
  # FSTYPE of the container layer in a LUKS setup is crypto_LUKS; the fs that
  # holds pgdata.img itself stays plain ext4 — hence the FULL chain, not just
  # the leaf device.
  chain="$(lsblk -s -no FSTYPE,TYPE "$source_dev" 2>/dev/null || true)"
  printf '%s\n' "$chain"
  dev_type="$(lsblk -no TYPE "$source_dev" 2>/dev/null | head -n 1 || true)"

  if grep -q 'crypto_LUKS' <<<"$chain"; then
    result=ENCRYPTED
    say "→ crypto_LUKS present in the device chain: the database volume is ENCRYPTED at rest."
  elif [[ "$dev_type" != "dm" ]]; then
    result=NOT-ENCRYPTED
    say "→ plain ${fstype:-?} directly on a non-dm device ($source_dev): NOT encrypted at rest."
  else
    # device-mapper without a visible crypto_LUKS ancestor (unusual — e.g. LVM
    # without LUKS, or loop devices hidden): refuse to guess.
    say "→ device-mapper device but no crypto_LUKS found in the chain — verify manually"
    say "  (e.g. sudo dmsetup table, cryptsetup isLuks /var/lib/bwa/pgdata.img) before recording."
    result=UNKNOWN
  fi
fi

say ""
say "RECORD: date=$(date -u +%Y-%m-%dT%H:%M:%SZ) method='lsblk -f + findmnt on the bwa-pgdata volume path' result=$result"
