#!/usr/bin/env bash
# check-fallback.sh — fail unless the Worker's last GLM fallback check is good and recent.
# Env: BASE_URL (required), NEWER_THAN (optional ISO time: wait up to 20 minutes for a later check).
set -euo pipefail

not_before=$(date -u -d "${NEWER_THAN:-26 hours ago}" +%s)
attempts=1
if [[ -n "${NEWER_THAN:-}" ]]; then attempts=21; fi

for ((i = 1; i <= attempts; i++)); do
  body=$(curl -sS --max-time 30 "${BASE_URL%/}/health/fallback" | head -c 500 | tr -d '\r\n' || true)
  checked_at=$(jq -r '.checkedAt // empty' <<<"$body" 2>/dev/null || true)
  if [[ -n "$checked_at" ]] && (($(date -u -d "$checked_at" +%s) >= not_before)); then
    if [[ "$(jq -r '.ok' <<<"$body")" == true ]]; then
      echo "::notice::GLM fallback OK: $body"
      exit 0
    fi
    echo "::error::GLM fallback does not answer: $body"
    exit 1
  fi
  if ((i < attempts)); then sleep "${POLL_SECONDS:-60}"; fi
done
echo "::error::No recent GLM fallback check. Last response: ${body:-none}"
exit 1
