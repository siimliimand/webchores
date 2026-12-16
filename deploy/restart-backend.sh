#!/usr/bin/env bash
# Restarts the backend after a deploy. Needs sudo (run on the server, as siim).
# The old process drains for about 90 s: expect ~1.5 min of 502s behind Cloudflare.
set -euo pipefail
sudo systemctl restart bwa-api
sleep 5
systemctl is-active bwa-api
