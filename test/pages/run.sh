#!/usr/bin/env bash
#
# Runs the Pages site builder (lib/pages/site-builder.ts) and the scan
# deleter (lib/pages/delete-scan.mjs) over every case under builder/ and
# delete/, and compares what they leave behind with the case's expected/:
#
#   manifest  every path in the pages root (builder) or the site data
#             directory (delete) afterwards: type, mode, sha256 of files
#   stdout    standard output, the case's directory written as @CASE@
#   status    exit status
#   files/    a readable copy of each JSON file up to 64 KiB the tool wrote
#             (compared through the manifest; shown as a diff when it differs)
#
# The expected output is what the Java versions these replaced
# (scripts/github_pages_builder.java and scripts/delete_scan.java with
# Gson 2.10.1 on JDK 17, toolkit commit d708e07) produced from the same
# input, recorded with BUILDER/DELETER pointing at them and --update. It is
# the specification now: change it only on purpose.
#
# Except, on purpose, for two things. The Java builder counted passed
# misconfiguration checks ("Status": "PASS") as findings; site-builder.ts
# counts failures only, and the cases whose new history entry comes from
# shared/selftest-scan record that.
# And where the Java deleter could delete outside a run's
# directory: delete-scan.mjs refuses a channel or timestamp that is not a
# plain name. The cases delete/traversal-*, delete/invalid-channel-*,
# delete/empty-timestamp-single and delete/list record its output instead.
#
# A builder case has config.json (the builder configuration; @CASE@ and
# @SHARED@ stand for the case's work copy and shared/), or args (one argument
# per line) instead, and may have out/ (scan results), root/ (the pages root
# before the run) and setup.sh (run in the work copy first, for what git
# cannot hold: empty directories, links, invalid UTF-8). A delete case has
# args and site/ (the directory it runs in) and may have setup.sh.
#
# Usage: test/pages/run.sh [--update] [builder|delete|<kind>/<case>|<case>...]
# Environment: BUILDER, DELETER  the commands to test (default: Node);
#              KEEP_WORK=1       keep the work directory and print its path

set -euo pipefail
umask 022
export LC_ALL=C.UTF-8 LANG=C.UTF-8

HERE=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
REPO=$(cd "$HERE/../.." && pwd -P)
read -r -a BUILDER_CMD <<< "${BUILDER:-node $REPO/lib/pages/site-builder.ts}"
read -r -a DELETER_CMD <<< "${DELETER:-node $REPO/lib/pages/delete-scan.mjs}"

UPDATE=false
if [ "${1:-}" = --update ]; then UPDATE=true; shift; fi
ONLY=("$@")

WORK=$(mktemp -d)
if [ "${KEEP_WORK:-}" = 1 ]; then
    echo "work directory: $WORK"
else
    trap 'rm -rf "$WORK"' EXIT
fi
cp -R "$HERE/shared" "$WORK/shared"
chmod -R go-w "$WORK/shared"

manifest() {
    (
        cd "$1"
        find . -mindepth 1 -print0 | sort -z | while IFS= read -r -d '' p; do
            if [ -L "$p" ]; then
                printf 'l %s -> %s\n' "$p" "$(readlink "$p")"
            elif [ -d "$p" ]; then
                printf 'd %s %s\n' "$(stat -c %a "$p")" "$p"
            else
                printf 'f %s %s %s\n' "$(stat -c %a "$p")" "$(sha256sum < "$p" | cut -d' ' -f1)" "$p"
            fi
        done
    )
}

# The JSON files a run wrote, for files/.
written_json() {
    (cd "$1" && find . -type f \( -path './data/hist/*.json' -o -name scan-run.json \) | sort)
}

failed=()
ran=0

check() { # <kind> <name> <tree> <work>
    local kind=$1 name=$2 tree=$3 w=$4 expected="$HERE/$1/$2/expected"
    manifest "$tree" > "$w/actual-manifest"
    sed -e "s|$w|@CASE@|g" -e "s|$WORK/shared|@SHARED@|g" "$w/stdout" > "$w/actual-stdout"
    if $UPDATE; then
        rm -rf "$expected"
        mkdir -p "$expected/files"
        cp "$w/actual-manifest" "$expected/manifest"
        cp "$w/actual-stdout" "$expected/stdout"
        echo "$status" > "$expected/status"
        while IFS= read -r f; do
            # The manifest's sha256 is what is compared; a readable copy
            # of a large file (the retention cases' histories) adds nothing.
            [ "$(stat -c %s "$tree/$f")" -le 65536 ] || continue
            mkdir -p "$expected/files/$(dirname "$f")"
            cp "$tree/$f" "$expected/files/$f"
        done < <(written_json "$tree")
        echo "recorded $kind/$name"
        return
    fi
    local ok=true
    if ! diff -u "$expected/manifest" "$w/actual-manifest" > "$w/diff"; then
        ok=false
        echo "--- $kind/$name: files differ"
        cat "$w/diff"
        while IFS= read -r f; do
            [ -f "$expected/files/$f" ] && diff -u "$expected/files/$f" "$tree/$f" || true
        done < <(written_json "$tree")
    fi
    if ! diff -u "$expected/stdout" "$w/actual-stdout"; then
        ok=false
        echo "--- $kind/$name: stdout differs"
    fi
    if [ "$(cat "$expected/status")" != "$status" ]; then
        ok=false
        echo "--- $kind/$name: exit status $status, expected $(cat "$expected/status")"
        sed 's/^/    stderr: /' "$w/stderr"
    fi
    if $ok; then echo "ok   $kind/$name"; else failed+=("$kind/$name"); fi
}

selected() { # <kind> <name>
    [ ${#ONLY[@]} -eq 0 ] && return 0
    local c
    for c in "${ONLY[@]}"; do
        case $c in "$1" | "$1/$2" | "$2") return 0 ;; esac
    done
    return 1
}

prepare() { # <src> <work>
    mkdir -p "$2"
    cp -R "$1/." "$2/"
    rm -rf "$2/expected"
    chmod -R go-w "$2"
    if [ -f "$2/setup.sh" ]; then (cd "$2" && bash ./setup.sh) && rm "$2/setup.sh"; fi
}

args_of() { # <work>: the case's args, one per line, placeholders filled in
    local line
    ARGS=()
    while IFS= read -r line || [ -n "$line" ]; do
        line=${line//@CASE@/$1}
        ARGS+=("${line//@SHARED@/$WORK/shared}")
    done < "$1/args"
}

for src in "$HERE"/builder/*/; do
    name=$(basename "$src")
    selected builder "$name" || continue
    w="$WORK/builder/$name"
    prepare "$src" "$w"
    mkdir -p "$w/root"
    if [ -f "$w/config.json" ]; then
        sed -e "s|@CASE@|$w|g" -e "s|@SHARED@|$WORK/shared|g" "$w/config.json" > "$w/builder-config.json"
        ARGS=("$w/builder-config.json")
    else
        args_of "$w"
    fi
    status=0
    (cd "$w" && "${BUILDER_CMD[@]}" "${ARGS[@]}") > "$w/stdout" 2> "$w/stderr" || status=$?
    check builder "$name" "$w/root" "$w"
    ran=$((ran + 1))
done

for src in "$HERE"/delete/*/; do
    name=$(basename "$src")
    selected delete "$name" || continue
    w="$WORK/delete/$name"
    prepare "$src" "$w"
    mkdir -p "$w/site"
    args_of "$w"
    status=0
    (cd "$w/site" && "${DELETER_CMD[@]}" "${ARGS[@]}") > "$w/stdout" 2> "$w/stderr" || status=$?
    check delete "$name" "$w/site" "$w"
    ran=$((ran + 1))
done

if [ ${#failed[@]} -gt 0 ]; then
    echo "${#failed[@]} of $ran cases differ from the recorded output: ${failed[*]}"
    exit 1
fi
$UPDATE || echo "ok: $ran cases match the recorded output"
