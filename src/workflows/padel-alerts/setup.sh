#!/bin/bash
# Switch on padel-alerts: asks for the Google app password (hidden while you type), saves it to
# .env, sends a test email, and restarts the daemon. Safe to run again with a new password.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../.."

if ! grep -q '^PADEL_ALERTS_GMAIL_USER=.' .env; then
  read -r -p "Gmail address: " address
  printf '\nPADEL_ALERTS_GMAIL_USER=%s\n' "$address" >> .env
fi

read -r -s -p "Google app password (hidden): " password
echo
password="$(printf '%s' "$password" | tr -d '[:space:]')"
if ! [[ "$password" =~ ^[a-z]{16}$ ]]; then
  echo "That doesn't look like an app password (16 letters, spaces are fine). Nothing was saved." >&2
  exit 1
fi

# Replace the old line if there is one. The new file is complete before it takes .env's place.
umask 077
tmp="$(mktemp .env.XXXXXX)"
trap 'rm -f "$tmp"' EXIT
grep -v '^PADEL_ALERTS_GMAIL_APP_PASSWORD=' .env > "$tmp"
[ -z "$(tail -c1 "$tmp")" ] || echo >> "$tmp"
printf 'PADEL_ALERTS_GMAIL_APP_PASSWORD=%s\n' "$password" >> "$tmp"
mv "$tmp" .env
echo "Saved to .env."

node_modules/.bin/tsx src/workflows/padel-alerts/send-test.ts
scripts/safe-restart.sh
echo "Done. The first check runs within five minutes."
