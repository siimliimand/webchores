#!/usr/bin/env sh
# enable-hosted-ai.sh — install the hosted-AI env block into /etc/bwa/bwa.env
# on the production server and restart bwa-api. PRIVILEGED (sudo on the
# server, which prompts for the owner's password over the ssh tty) — run by
# the owner, from the repo root, like the other deploy one-shots here.
#
#   sh deploy/enable-hosted-ai.sh            # default host below
#   sh deploy/enable-hosted-ai.sh siim@host  # override
#
# Values (decision-log 026):
#   AI_VENDOR / AI_API_KEY / AI_MODEL come from the repo-root .env
#   (owner-managed, gitignored — the tilde in ~deepseek/deepseek-flash-latest
#   is part of OpenRouter's id, do not "fix" it away).
#   Prices are the owner's vendor pricing; caps are decision 016/017's pins.
#   The trial caps keep the env defaults (decision 025) — not set here.
#
# Secrets travel through ssh stdin to the remote `cat >>`: never in argv,
# never echoed, never written outside a 0600 temp file that is removed on
# exit. Any pre-existing AI_* lines in bwa.env are REPLACED (the block is
# authoritative); every non-AI line is untouched.
set -eu

HOST="${1:-siim@185.213.25.5}"
[ -f .env ] || { echo "run from the repo root (reads ./.env)" >&2; exit 1; }

# --- gather + sanity-check locally (failure output names, never values) ---
val() { grep -E "^$1=" .env | head -1 | cut -d= -f2-; }
VENDOR=$(val AI_VENDOR)
KEY=$(val AI_API_KEY)
MODEL=$(val AI_MODEL)

[ -n "$VENDOR" ] || { echo ".env has no AI_VENDOR" >&2; exit 1; }
[ -n "$KEY" ] || { echo ".env has no AI_API_KEY" >&2; exit 1; }
[ -n "$MODEL" ] || { echo ".env has no AI_MODEL" >&2; exit 1; }
case "$VENDOR" in
  openrouter|google) ;;
  *) echo "AI_VENDOR=$VENDOR is not openrouter|google (env contract)" >&2; exit 1 ;;
esac

# Decision-log 026 (model), 057 (prices: what eu.openrouter.ai bills) and 016/017 (caps):
AI_INPUT_USD_PER_MTOK=0.15
AI_OUTPUT_USD_PER_MTOK=0.80
AI_MONTHLY_CAP_USD=5
AI_WORKFLOW_DAILY_ATTEMPTS=10

BLOCK=$(mktemp)
trap 'rm -f "$BLOCK"' EXIT
chmod 600 "$BLOCK"
{
  printf 'AI_VENDOR=%s\n' "$VENDOR"
  printf 'AI_API_KEY=%s\n' "$KEY"
  printf 'AI_MODEL=%s\n' "$MODEL"
  printf 'AI_INPUT_USD_PER_MTOK=%s\n' "$AI_INPUT_USD_PER_MTOK"
  printf 'AI_OUTPUT_USD_PER_MTOK=%s\n' "$AI_OUTPUT_USD_PER_MTOK"
  printf 'AI_MONTHLY_CAP_USD=%s\n' "$AI_MONTHLY_CAP_USD"
  printf 'AI_WORKFLOW_DAILY_ATTEMPTS=%s\n' "$AI_WORKFLOW_DAILY_ATTEMPTS"
  # The building model (decision-log 056) goes along when .env has one: every
  # AI_* line on the server is replaced, so it would otherwise be lost.
  for name in AI_BUILD_MODEL AI_BUILD_INPUT_USD_PER_MTOK AI_BUILD_OUTPUT_USD_PER_MTOK; do
    if [ -n "$(val "$name")" ]; then printf '%s=%s\n' "$name" "$(val "$name")"; fi
  done
} > "$BLOCK"

echo "Installing: AI_VENDOR=$VENDOR AI_MODEL=$MODEL + prices/caps per decision-log 026 and 057 (API key not shown)."
echo "Existing AI_* lines in /etc/bwa/bwa.env are replaced; the rest is untouched."
echo "You will be prompted for the server's sudo password."
# The block flows via stdin into the remote `cat >>`; sudo reads the password
# from the tty (-t). Single restart, then the unit's state as the receipt.
cat "$BLOCK" | ssh -t "$HOST" 'sudo sh -c "sed -i \"/^AI_/d\" /etc/bwa/bwa.env && cat >> /etc/bwa/bwa.env && chmod 600 /etc/bwa/bwa.env && systemctl restart bwa-api && sleep 1 && systemctl is-active bwa-api"'
echo "If the last line said 'active': hosted AI is on. Verify with:"
echo "  ssh $HOST journalctl -u bwa-api -n 20 --no-pager"
