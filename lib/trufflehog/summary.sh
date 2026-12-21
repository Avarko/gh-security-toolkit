#!/usr/bin/env bash
#
# Writes the job summary for a TruffleHog report (trufflehog.sh's
# trufflehog.json): mode, counts and one row per finding, values never shown.
# Usage: summary.sh <trufflehog.json>

set -euo pipefail

REPORT=${1:?usage: summary.sh <trufflehog.json>}
# Every value written here comes from the report, which comes from the
# scanned repository: file names are attacker-chosen on a fork PR. jq
# writes them as data, with Markdown table metacharacters escaped.
{
  echo "### 🔐 TruffleHog secret scan"
  echo ""
  jq -r '"- Mode: \(.mode)\n- Results: \(.results)\n- Verification: \(if .verify then "on" else "off" end)\n"' "$REPORT"
  if [ "$(jq '.findings | length' "$REPORT")" = "0" ]; then
    echo "✅ No secrets found"
  else
    jq -r '"⚠️ **\(.findings | length)** potential secret(s), \([.findings[] | select(.verified)] | length) verified\n"' "$REPORT"
    echo "| Detector | File | Line | Commit | Verified |"
    echo "|---|---|---|---|---|"
    jq -r 'def md: tostring | gsub("[[:cntrl:]]"; " ") | gsub("(?<c>[|`<>\\[\\]*_])"; "\\\(.c)") | gsub("@"; "@\u200b");
      .findings[:50][] | "| \(.detector|md) | \(.file|md) | \(.line // "" | md) | \(.commit // "" | .[0:8]) | \(if .verified then "🚨 yes" else "no" end) |"' "$REPORT"
    echo ""
    echo "Values are not shown. Remove the secret, rotate it if it was ever pushed, or mark a false positive in .trufflehogignore or with a \`# trufflehog:ignore\` comment."
  fi
} >> "$GITHUB_STEP_SUMMARY"
