mkdir -p root/data/hist
{ printf '{"version": 1, "reports": ['; sep=; for i in $(seq 1 501); do printf '%s{"channel": "main", "timestamp": "2026%06d-000000", "hasJacoco": true}' "$sep" "$i"; sep=,; done; printf ']}'; } > root/data/hist/test-report-history.json
