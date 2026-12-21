#!/usr/bin/env bash
#
# Gives the Pages builder the scan's reports under the names it reads:
#   trivy-fs-results.json     Trivy's fs (vulnerabilities, secrets) and config
#                             (misconfigurations) reports in one, as the
#                             single `trivy fs --scanners vuln,misconfig` run
#                             before v3 wrote it
#   trivy-image-results.json  Trivy's image report
#   semgrep-results.json      Semgrep's report
# Usage: pages-results.sh <scan-dir> <outdir>

set -euo pipefail

[ $# -eq 2 ] || { echo "Usage: $0 <scan-dir> <outdir>" >&2; exit 1; }
scan=$1
out=$2
mkdir -p "$out"

fs="$scan/trivy-fs.json"
config="$scan/trivy-config.json"
if [ -s "$fs" ] && [ -s "$config" ]; then
	jq -s '.[0] + {Results: ((.[0].Results // []) + (.[1].Results // []))}' "$fs" "$config" >"$out/trivy-fs-results.json"
elif [ -s "$fs" ]; then
	cp "$fs" "$out/trivy-fs-results.json"
elif [ -s "$config" ]; then
	cp "$config" "$out/trivy-fs-results.json"
fi
if [ -s "$scan/trivy-image.json" ]; then cp "$scan/trivy-image.json" "$out/trivy-image-results.json"; fi
if [ -s "$scan/semgrep.json" ]; then cp "$scan/semgrep.json" "$out/semgrep-results.json"; fi
cp "$scan/manifest.json" "$out/manifest.json"
