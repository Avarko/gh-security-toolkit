#!/usr/bin/env bash
#
# Restores the Pages site data a previous run left (scan-history.tar.gz in
# the artifact __gh_security_toolkit__github_pages_site_data) into the pages
# root, so the builder adds this run to it.
#
# The workflow's history job finds and downloads that artifact (it alone has
# actions: read) and hands it to this run; this script only unpacks it, in
# the build job, which has no write permission. The archive is the previous
# run's output, so it is unpacked with no absolute or parent paths, and only
# the files the site builder writes are taken from it: the two history
# files, each run's result JSON, and a test report run's coverage/ and tests/.
# Anything else (an index.html or a script under data/, which would be served
# from the dashboard's origin) is left out with a warning. The history files
# must have the shape the builder writes, or nothing is restored.
#
# Which run the archive came from is the history job's check (default
# branch, this repository, push, schedule or workflow_dispatch). Nothing
# proves which job of that run wrote it: a step that runs untrusted code in
# such a run (a build dependency, say) could upload one. Signing the archive
# in the build job and checking that on restore would; it is not done.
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

# Line i of one listing is member i of the other: tar escapes a newline in
# a name, and no name with a backslash is taken.
mapfile -t type_list <<<"$types"
mapfile -t name_list <<<"$names"
[ "${#type_list[@]}" -eq "${#name_list[@]}" ] || { echo "::error::could not read the previous site data's listing" >&2; exit 1; }
seg='[A-Za-z0-9][A-Za-z0-9._-]*'
file_seg='[A-Za-z0-9._+@=,()$~ -]+'
uuid='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
allowed="^data/(hist/(scan-history|test-report-history)\.json|runs/$seg/$seg/((trivy-fs-results|trivy-image-results|semgrep-results|scan-run)\.json|DEPENDABOT_SUMMARY\.md|(coverage|tests)(/$file_seg)+))$"
members="$(mktemp)"
trap 'rm -f "$members"' EXIT
dropped=()
for i in "${!name_list[@]}"; do
    [ "${type_list[$i]}" = "-" ] || continue
    member=${name_list[$i]}
    path=${member#./}
    if [[ $path =~ $allowed ]]; then
        printf '%s\n' "$member" >>"$members"
    elif [[ ! $path =~ ^data/$uuid/ ]]; then
        # Legacy tenant directories are dropped below anyway.
        dropped+=("$path")
    fi
done
if [ "${#dropped[@]}" -gt 0 ]; then
    echo "::warning::previous site data holds ${#dropped[@]} file(s) the site builder does not write; left out: ${dropped[*]:0:5}" >&2
fi

echo "📦 Restoring GitHub Pages site data from the previous run..."
# An empty list would make tar extract everything.
if [ -s "$members" ]; then
    tar -xzf "$ARCHIVE" -C "$PAGES_ROOT" --no-same-owner --no-same-permissions \
        --no-wildcards --no-recursion --verbatim-files-from -T "$members"
fi

# The shape the builder writes (ScanHistory, TestReportHistory). A history
# that is not would be deployed as it is and carried forward.
check_history() {  # file, list key
    [ -f "$1" ] || return 0
    jq -e --arg k "$2" '
        type == "object" and (.[$k] | type == "array")
        and all(.[$k][]; type == "object"
            and (.channel | type == "string") and (.timestamp | type == "string"))' "$1" >/dev/null 2>&1 \
        || { echo "::error::previous site data: $(basename "$1") is not a history the site builder wrote; not restoring it. Delete the site data artifact to start the history again." >&2; rm -rf "${PAGES_ROOT:?}/data"; exit 1; }
}
check_history "$PAGES_ROOT/data/hist/scan-history.json" scans
check_history "$PAGES_ROOT/data/hist/test-report-history.json" reports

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
