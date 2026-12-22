# shellcheck shell=bash
# Run by test/pages/run.sh in the case's work copy, before the tool.
# Directories a traversing timestamp would reach: site/keep, data/hist and
# the channel directory itself.
mkdir -p site/data/hist site/data/runs/c/20250101-000000 site/keep site/data/runs/c/.hidden
echo keep > site/keep/file
echo run > site/data/runs/c/20250101-000000/scan-run.json
echo hidden > site/data/runs/c/.hidden/file
