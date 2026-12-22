# shellcheck shell=bash
# Run by test/pages/run.sh in the case's work copy, before the tool.
mkdir -p root/data/hist
{ printf '{"version": 2, "scans": ['; sep=; for i in $(seq 0 502); do printf '%s{"channel": "nightly", "timestamp": "2025%06d-000000", "metadata": {"branch": "main"}, "semgrepResults": {"totalErrors": %d}}' "$sep" "$i" "$i"; sep=,; done; printf ']}'; } > root/data/hist/scan-history.json
