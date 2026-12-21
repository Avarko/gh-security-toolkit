#!/usr/bin/env bash
#
# Builds the GitHub Pages site for one run: the previous site data plus this
# run's results (a security scan or test reports, with scan-context.json),
# and the dashboard, from this toolkit commit's own sources.
#
# Runs in the build job of security-scan.yml and test-reports.yml, which has
# contents: read and nothing else. Deploying the result is the deploy job's,
# with GitHub's own actions only.
#
# Usage: build-site.sh <outdir> <history-dir> <work-dir>
#   outdir       this run's results and scan-context.json
#   history-dir  the previous site data the history job handed over (may be
#                empty)
#   work-dir     an empty directory; gets site/ (to deploy) and
#                site-data/scan-history.tar.gz (the next run's history)
# Environment: RUNNER_TEMP, GITHUB_*. The dashboard's display names come in
# scan-context.json (read-client-config.sh applied any overrides there).

set -euo pipefail

[ $# -eq 3 ] || { echo "Usage: $0 <outdir> <history-dir> <work-dir>" >&2; exit 1; }
TOOLKIT=$(cd "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
OUTDIR=$(cd "$1" && pwd -P)
HISTORY_DIR=$2
mkdir -p "$3"
WORK=$(cd "$3" && pwd -P)
ROOT="$WORK/pages-root"
SITE="$WORK/site"
mkdir -p "$ROOT" "$SITE" "$WORK/site-data"

"$TOOLKIT/lib/pages/validate-github-context.sh" "${GITHUB_REPOSITORY_OWNER:-}" "${GITHUB_REPOSITORY:-}"
"$TOOLKIT/scripts/install-jbang.sh"
# install-jbang.sh puts jbang on GITHUB_PATH for later steps; this step
# needs it now, from where that script unpacks it.
JBANG=$(ls -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}"/jbang-*/jbang-*/bin/jbang 2>/dev/null | head -n 1)
[ -x "$JBANG" ] || { echo "::error::jbang was not installed" >&2; exit 1; }

echo "🎨 Building the dashboard from this toolkit commit"
rm -rf "$WORK/dashboard-src"
cp -R "$TOOLKIT/dashboard" "$WORK/dashboard-src"
(cd "$WORK/dashboard-src" && npm ci --engine-strict --ignore-scripts && npm run build)
mkdir -p "$WORK/dashboard-build"
cp -R "$WORK/dashboard-src/dist/." "$WORK/dashboard-build/"

cd "$ROOT"
"$TOOLKIT/lib/pages/restore-history.sh" "$HISTORY_DIR" "$ROOT"
"$TOOLKIT/lib/pages/create-config.sh" "$OUTDIR" "$WORK/builder-config.json" "" "$WORK/dashboard-build"

echo "🏗️  Building GitHub Pages (incremental update)..."
"$JBANG" "$TOOLKIT/scripts/github_pages_builder.java" "$WORK/builder-config.json"

"$TOOLKIT/lib/pages/archive-scan-history.sh" "$ROOT" "$WORK/site-data"

for item in data index.html assets favicon.ico 404.html config; do
    if [ -e "$ROOT/$item" ]; then mv "$ROOT/$item" "$SITE/"; fi
done
echo "✅ Site prepared at $SITE"
