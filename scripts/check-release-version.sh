#!/usr/bin/env bash
#
# The version rules of release.yml, in one place because the workflow applies
# them three times: before the tests, after them, and after the approval.
#
#   check-release-version.sh <3.x.y> [--tag-required]
#
# Runs in a checkout of the commit to release, with all tags. Needs gh and
# GH_TOKEN (contents: read), GITHUB_REPOSITORY, and in a workflow
# GITHUB_OUTPUT and GITHUB_STEP_SUMMARY. Writes the outputs tag, major and
# move_major.
#
# --tag-required: the v3.x.y tag must exist. Without it a missing tag is fine;
# one that exists must name this commit either way.
#
# Tested by test/release/run.sh.

set -euo pipefail

VERSION=${1:-}
REQUIRED=${2:-}
SHAPE='^v3\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

fail() {
    echo "::error::$*"
    exit 1
}

[[ v$VERSION =~ $SHAPE ]] \
    || fail "'$VERSION' is not a 3.x.y version. A new major is a decision of its own: see SECURITY.md, Releasing."
case $REQUIRED in "" | --tag-required) ;; *) fail "unknown argument '$REQUIRED'" ;; esac

tag="v$VERSION"
major="v${VERSION%%.*}"
head=$(git rev-parse HEAD)

# What is newest is read from the published GitHub releases, not from the
# tags: a mistyped tag cannot be deleted (the "Protect release tags" ruleset)
# and would otherwise stand in the way of every version below it.
published=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
    --jq '.[] | select((.draft or .prerelease) | not) | .tag_name') \
    || fail "Could not list the GitHub releases."
published=$(grep -E "$SHAPE" <<< "$published" || true)
newest=$(printf '%s\n%s\n' "$published" "$tag" | sort -V | tail -n 1)

# The major tag only ever moves forward. An older version is accepted only
# when it has its GitHub release, to repeat the steps of a run that stopped
# halfway; released after a newer one it would also take "Latest" from it.
move_major=true
if [ "$newest" != "$tag" ]; then
    grep -qxF "$tag" <<< "$published" \
        || fail "$tag is older than $newest and has no GitHub release. An older version is only completed, never released after a newer one."
    echo "::warning::$newest is newer than $tag; $major stays on $newest."
    move_major=false
fi

if git rev-parse -q --verify "refs/tags/$tag" > /dev/null; then
    # On another commit it is a released version, which never moves, or a tag
    # put on the wrong commit, which cannot be moved either.
    on=$(git rev-parse -q --verify "refs/tags/$tag^{commit}") || fail "$tag does not name a commit."
    [ "$on" = "$head" ] \
        || fail "$tag is on ${on:0:7}, not on this run's commit ${head:0:7}. Version tags are never moved; release the next version."
    echo "$tag -> $head"
elif [ -n "$REQUIRED" ]; then
    {
        echo "### The tests passed: tag $tag"
        echo
        echo "Only a repository admin can create this tag. In a clone of this repository:"
        echo
        echo '```'
        echo "git fetch origin main"
        echo "git tag -a $tag -m $tag $head"
        echo "git push origin refs/tags/$tag"
        echo '```'
        echo
        echo "Push only that tag, not \`--tags\`. scanx installations move to it at their next update check, before the approval below, and it cannot be moved or deleted."
        echo
        echo "Then choose **Re-run failed jobs** on this run. It keeps the run's commit and the test results, and goes on to the approval. A new dispatch would take main's tip, which may have moved."
    } >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
    fail "$tag does not exist yet. Tag ${head:0:7} by hand, then re-run the failed jobs (the summary has the commands)."
else
    echo "$tag does not exist yet; it is created by hand once the tests have passed."
fi

{
    echo "tag=$tag"
    echo "major=$major"
    echo "move_major=$move_major"
} >> "${GITHUB_OUTPUT:-/dev/stdout}"
