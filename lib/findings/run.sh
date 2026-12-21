#!/usr/bin/env bash
#
# Turns a scan's reports into findings.json and FINDINGS.md, compared with
# the previous scan of the same channel, and sets the scan job's outputs.
# Runs in scan.yml's scan job (contents: read). The previous findings.json
# reaches it from the baseline job, the only one that may read the
# repository's artifacts.
#
# Environment:
#   INPUT_SCAN_DIR   the scan's output directory; findings.json and
#                    FINDINGS.md are written here
#   INPUT_PREVIOUS   the previous run's findings.json, or empty
#   INPUT_CHANNEL    the channel (may be empty: no comparison)
#   INPUT_FAIL_ON    CRITICAL, HIGH, MEDIUM, LOW or none
# Outputs: findings, summary, new-high-critical, has-previous, fail ("true"
# when fail-on is met; the workflow fails the job after uploading).

set -euo pipefail

dir="$INPUT_SCAN_DIR"
INPUT_CHANNEL=${INPUT_CHANNEL:-}
[ -d "$dir" ] || { echo "::error::scan directory '$dir' does not exist"; exit 1; }
case "$INPUT_FAIL_ON" in
	CRITICAL | HIGH | MEDIUM | LOW | none) ;;
	*) echo "::error::fail-on must be CRITICAL, HIGH, MEDIUM, LOW or none, not '$INPUT_FAIL_ON'"; exit 1 ;;
esac

prev="${INPUT_PREVIOUS:-}"
if [ -n "$prev" ] && [ ! -s "$prev" ]; then
	prev=""
fi
# The artifact is named after the channel, but a channel is recorded in the
# file too: a findings.json of another channel is no baseline for this one.
if [ -n "$prev" ] && [ "$(jq -r '.channel // ""' "$prev" 2>/dev/null)" != "$INPUT_CHANNEL" ]; then
	echo "::warning::the previous findings.json is of another channel; nothing to compare with"
	prev=""
fi

FINDINGS_CHANNEL="$INPUT_CHANNEL" "$(dirname -- "${BASH_SOURCE[0]}")/findings.sh" "$dir" ${prev:+"$prev"}

new_hc=$(jq '[.comparison.new[]? | select(.severity == "CRITICAL" or .severity == "HIGH")] | length' "$dir/findings.json")
has_prev=$(jq -r 'if .comparison then "true" else "false" end' "$dir/findings.json")
fail=false
if [ "$INPUT_FAIL_ON" != none ]; then
	n=$(jq --arg t "$INPUT_FAIL_ON" '
		def rank: {CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1}[.] // 0;
		[.comparison.new[]? | select((.severity | rank) >= ($t | rank))] | length' "$dir/findings.json")
	if [ "$n" -gt 0 ]; then
		echo "::error::$n new finding(s) at $INPUT_FAIL_ON or above since the previous scan"
		fail=true
	fi
fi
{
	echo "findings=$dir/findings.json"
	echo "summary=$dir/FINDINGS.md"
	echo "new-high-critical=$new_hc"
	echo "has-previous=$has_prev"
	echo "fail=$fail"
} >>"${GITHUB_OUTPUT:-/dev/null}"
cat "$dir/FINDINGS.md" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
