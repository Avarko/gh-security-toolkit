#!/usr/bin/env bash
#
# Runs scripts/check-release-version.sh in a throwaway repository, with a stub
# gh that lists the releases in $RELEASES (or fails when it is "error").

set -euo pipefail

SCRIPT=$(cd "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)/scripts/check-release-version.sh
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/bin" "$WORK/repo"
cat > "$WORK/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ "$RELEASES" != error ] || { echo "gh: HTTP 502" >&2; exit 1; }
printf '%s\n' $RELEASES
STUB
chmod +x "$WORK/bin/gh"
export PATH="$WORK/bin:$PATH" GITHUB_REPOSITORY=owner/repo
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
cd "$WORK/repo"
git init -q -b main
git commit -q --allow-empty -m old
for t in v3.0.0 v3.0.1 v3.10.0 v3.1.0-rc1 v3.01.0; do git tag "$t"; done
git commit -q --allow-empty -m new
git tag v3.0.2
git tag -a v3.0.3 -m v3.0.3
git tag v3.0.9 "$(git rev-parse 'HEAD^{tree}')"

failed=0
# check <name> <exit status> <text expected in the output> <releases> <args...>
check() {
    local name=$1 status=$2 want=$3 got=0
    export RELEASES=$4
    shift 4
    : > "$WORK/out"; : > "$WORK/summary"
    GITHUB_OUTPUT="$WORK/out" GITHUB_STEP_SUMMARY="$WORK/summary" "$SCRIPT" "$@" > "$WORK/log" 2>&1 || got=$?
    cat "$WORK/out" "$WORK/summary" >> "$WORK/log"
    # Outputs only from a check that passed.
    if [ "$got" = "$status" ] && grep -qF -- "$want" "$WORK/log" \
        && { [ "$got" = 0 ] || [ ! -s "$WORK/out" ]; }; then
        echo "ok   $name"
    else
        echo "FAIL $name (status $got, expected $status and '$want')"
        sed 's/^/     /' "$WORK/log"
        failed=1
    fi
}
R="v2.2.1 v3.0.0 v3.0.1"
head=$(git rev-parse HEAD)

check "new version, not tagged, before the tests" 0 "move_major=true" "$R" 3.1.0
check "new version, not tagged, tag required" 1 "git tag -a v3.1.0 -m v3.1.0 $head" "$R" 3.1.0 --tag-required
check "lightweight tag on this commit" 0 "move_major=true" "$R" 3.0.2 --tag-required
check "annotated tag on this commit" 0 "tag=v3.0.3" "$R" 3.0.3 --tag-required
check "mistyped higher tag does not block" 0 "move_major=true" "$R" 3.0.2
check "tag on another commit, before the tests" 1 "Version tags are never moved" "$R" 3.10.0
check "released version on another commit" 1 "Version tags are never moved" "$R" 3.0.1
check "tag on something that is not a commit" 1 "does not name a commit" "$R" 3.0.9
check "older, released: completed, v3 stays" 0 "move_major=false" "$R v3.0.2 v3.0.3" 3.0.2 --tag-required
check "older, never released" 1 "never released after a newer one" "$R v3.0.3" 3.0.2 --tag-required
check "newest compared by number" 1 "older than v3.10.0" "$R v3.9.0 v3.10.0" 3.9.1
check "newest already released: repeated" 0 "move_major=true" "$R v3.0.2" 3.0.2 --tag-required
check "first release" 0 "move_major=true" "" 3.0.2
check "releases cannot be listed" 1 "Could not list" error 3.0.2
for bad in "" 3.1 4.0.0 v3.1.0 3.01.0 3.1.0-rc1 $'3.1.0\n3.1.1' '3.1.0;id' '3.1.$(id)'; do
    check "refused: $(printf %q "$bad")" 1 "is not a 3.x.y version" "$R" "$bad"
done
check "unknown argument" 1 "unknown argument" "$R" 3.1.0 --tag
exit "$failed"
