#!/usr/bin/env bash
#
# Restores the Pages site data a previous run left (scan-history.tar.gz in
# the artifact __gh_security_toolkit__github_pages_site_data) into the pages
# root, so the builder adds this run to it.
#
# The workflow's history job finds and downloads that artifact (it alone has
# actions: read) and hands it to this run; this script only unpacks it, in
# the build job, which has no write permission. The archive is the previous
# run's output, so it is unpacked with no absolute or parent paths.
#
# Usage: restore-history.sh <downloaded-dir> <pages_root>
#   downloaded-dir  where the history job's artifact was downloaded; may be
#                   empty or missing on a channel's first run
#   pages_root      directory to restore data/ into

set -euo pipefail

[ $# -eq 2 ] || { echo "Usage: $0 <downloaded-dir> <pages_root>" >&2; exit 1; }
SRC="$1"
mkdir -p "$2"
PAGES_ROOT="$(cd "$2" && pwd -P)"
# download-artifact puts an artifact fetched by id either straight into its
# path or into a directory named after it; either is accepted, and more than
# one archive is refused rather than one picked.
ARCHIVE=""
if [ -d "$SRC" ]; then
    mapfile -t found < <(find "$SRC" -maxdepth 2 -type f -name scan-history.tar.gz)
    if [ "${#found[@]}" -gt 1 ]; then
        echo "::error::more than one scan-history.tar.gz under $SRC; not restoring" >&2
        exit 1
    fi
    ARCHIVE="${found[0]:-}"
fi

if [ -z "$ARCHIVE" ]; then
    echo "ℹ️  No previous site data: starting fresh"
    mkdir -p "$PAGES_ROOT/data"
    exit 0
fi

# Refuse members that would land outside the pages root, and anything but
# plain files and directories (a link could point the next write elsewhere).
types=$(tar -tvzf "$ARCHIVE" | awk '{print substr($1,1,1)}')
names=$(tar -tzf "$ARCHIVE")
if grep -qv '^[-d]$' <<<"$types"; then
    echo "::error::previous site data holds something other than files and directories; not restoring it" >&2
    exit 1
fi
if grep -qE '(^/|(^|/)\.\.(/|$))' <<<"$names"; then
    echo "::error::previous site data has absolute or parent paths; not restoring it" >&2
    exit 1
fi
# archive-scan-history.sh archives data/ and nothing else. Anything outside
# it (an index.html, assets/) would be deployed as part of the site.
if grep -qvE '^(\./)?data(/|$)' <<<"$names"; then
    echo "::error::previous site data has files outside data/; not restoring it" >&2
    exit 1
fi

echo "📦 Restoring GitHub Pages site data from the previous run..."
tar -xzf "$ARCHIVE" -C "$PAGES_ROOT" --no-same-owner --no-same-permissions

if [ -d "$PAGES_ROOT/data" ]; then
    # Multi-tenant layouts kept one directory per tenant UUID; the single
    # tenant layout does not, and the builder would carry them forward.
    UUID_PATTERN='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    for dir in "$PAGES_ROOT/data"/*; do
        [ -d "$dir" ] || continue
        name=$(basename "$dir")
        if [[ ${name,,} =~ $UUID_PATTERN ]]; then
            echo "   🗑️  Removing legacy GUID directory: $name"
            rm -rf -- "$dir"
        fi
    done
    echo "   ✅ Restored $(find "$PAGES_ROOT/data" -path "*/runs/*/*" -type d 2>/dev/null | wc -l) scan run(s)"
else
    mkdir -p "$PAGES_ROOT/data"
fi
