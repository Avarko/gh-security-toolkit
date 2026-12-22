#!/usr/bin/env bash
#
# Fetches the previous scan's findings.json for a channel: the newest
# unexpired artifact security-findings-<channel> from an earlier run on the
# baseline branch of this repository.
#
# Runs in scan.yml's baseline job, the only one with actions: read. That job
# checks out nothing of the caller and runs no scanner: only this script,
# from the toolkit commit the caller pinned, with gh, jq and unzip.
#
# Only that branch, and only runs of this repository: a pull request runs its
# own version of the workflow, and one from a fork (even of a branch named
# like the default branch) could otherwise upload a doctored baseline that
# marks its findings as known. The current run is skipped too: a re-run would
# compare with its own first attempt and could miss what is new.
#
# And only runs of one workflow file, started by push, schedule or
# workflow_dispatch. A pull_request_target or workflow_run run also reports
# the default branch while it may run a fork's code, and another workflow on
# that branch (one that builds pull requests' code, say) could upload an
# artifact of the same name. The workflow is the current run's own unless
# baseline-workflow names another (a pull request workflow comparing with a
# nightly one). That run must also have called this toolkit's scan.yml, and
# its commit must be on the branch: a tag named like the branch reports the
# tag's name as head_branch. The artifact listing carries none of this, so
# each candidate's run is looked up: at most MAX_RUNS of them.
#
# Environment:
#   INPUT_CHANNEL            the channel (required)
#   INPUT_BASELINE_BRANCH    the branch; empty: the repository's default branch
#   INPUT_BASELINE_WORKFLOW  .github/workflows/<file>; empty: this run's own
#   REPOSITORY_ID            github.repository_id
#   TOOLKIT_REPOSITORY       job.workflow_repository (owner/name of this toolkit)
#   GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN
# Usage: fetch-baseline.sh <out-dir>
# Writes <out-dir>/findings.json when there is a baseline, and found=true or
# found=false to GITHUB_OUTPUT. A failed API call fails the script: a check
# that goes quiet when the API is down would report every finding as known.

set -euo pipefail

out=${1:?usage: fetch-baseline.sh <out-dir>}
channel=${INPUT_CHANNEL:?INPUT_CHANNEL is required}
[[ $channel =~ ^[A-Za-z0-9]([A-Za-z0-9_-]{0,33}[A-Za-z0-9])?$ ]] || { echo "::error::channel '$channel': letters, digits, - and _, at most 35, starting and ending with a letter or digit"; exit 1; }
[[ ${REPOSITORY_ID:-} =~ ^[0-9]+$ ]] || { echo "::error::github.repository_id is empty"; exit 1; }

branch=${INPUT_BASELINE_BRANCH:-}
if [ -z "$branch" ]; then
	branch=$(gh api "repos/${GITHUB_REPOSITORY}" | jq -r '.default_branch // ""') \
		|| { echo "::error::could not read the default branch of ${GITHUB_REPOSITORY}"; exit 1; }
fi
[ -n "$branch" ] || { echo "::error::could not tell the default branch; set baseline-branch"; exit 1; }
# It goes into an API path below.
[[ $branch =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "::error::branch '$branch': only letters, digits, . _ / and - are supported"; exit 1; }

workflow=${INPUT_BASELINE_WORKFLOW:-}
if [ -z "$workflow" ]; then
	[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]] || { echo "::error::GITHUB_RUN_ID is empty"; exit 1; }
	workflow=$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}" | jq -r '.path // ""') \
		|| { echo "::error::could not read this run's workflow file; the token needs actions: read"; exit 1; }
fi
[[ $workflow =~ ^\.github/workflows/[A-Za-z0-9._-]+\.ya?ml$ ]] \
	|| { echo "::error::baseline-workflow '$workflow': a file under .github/workflows/"; exit 1; }
[[ ${TOOLKIT_REPOSITORY:-} =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "::error::TOOLKIT_REPOSITORY is empty"; exit 1; }
scan_workflow=$(printf '%s/.github/workflows/scan.yml' "$TOOLKIT_REPOSITORY" | tr '[:upper:]' '[:lower:]')
MAX_RUNS=20

name="security-findings-${channel}"
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

listing=$(gh api --paginate "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${name}&per_page=100") \
	|| { echo "::error::could not list the Actions artifacts of ${GITHUB_REPOSITORY}; the token needs actions: read"; exit 1; }
# --paginate prints one JSON document per page; -s joins them. Newest first;
# size capped so a stray huge artifact is not downloaded. awk, not head,
# under pipefail.
ids=$(printf '%s\n' "$listing" | jq -rs \
	--arg name "$name" --arg branch "$branch" \
	--argjson repo "$REPOSITORY_ID" --argjson run "${GITHUB_RUN_ID:-0}" '
	[.[].artifacts[]?
	 | select(.name == $name and (.expired | not)
	     and .workflow_run.head_branch == $branch
	     and .workflow_run.repository_id == $repo
	     and .workflow_run.head_repository_id == $repo
	     and .workflow_run.id != $run
	     and .size_in_bytes <= 52428800)]
	| sort_by(.created_at) | reverse | .[] | "\(.id)\t\(.workflow_run.id)\t\(.workflow_run.head_sha)"' | awk -v max="$MAX_RUNS" 'NR <= max')

found=false
downloads=0
skipped=0
while IFS=$'\t' read -r id run_id sha; do
	[ -n "$id" ] || continue
	[[ $id =~ ^[0-9]+$ && $run_id =~ ^[0-9]+$ && $sha =~ ^[0-9a-f]{40}$ ]] \
		|| { echo "::error::unexpected artifact '$id' of run '$run_id' at '$sha'"; exit 1; }
	run_info=$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}" | jq -r --arg want "$scan_workflow" '
		"\(.event // "")\t\(.path // "")\t\(any(.referenced_workflows[]?; (.path // "" | sub("@.*$"; "") | ascii_downcase) == $want))"') \
		|| { echo "::error::could not read run $run_id"; exit 1; }
	IFS=$'\t' read -r event path calls_scan <<<"$run_info"
	case "$event" in
		push | schedule | workflow_dispatch) ;;
		*) echo "Skipped artifact $id: run $run_id was started by '$event'"; skipped=$((skipped + 1)); continue ;;
	esac
	if [ "$path" != "$workflow" ]; then
		echo "Skipped artifact $id: run $run_id is of $path, not $workflow"
		skipped=$((skipped + 1))
		continue
	fi
	if [ "$calls_scan" != true ]; then
		echo "Skipped artifact $id: run $run_id did not call $TOOLKIT_REPOSITORY's scan.yml"
		skipped=$((skipped + 1))
		continue
	fi
	# identical or behind: the commit is the branch's tip or in its history.
	# 404: not a commit of this repository's history at all. heads/: a bare
	# name would also match a tag of that name, the case this is about.
	if cmp=$(gh api "repos/${GITHUB_REPOSITORY}/compare/heads/${branch}...${sha}?per_page=1" --jq '.status' 2>&1); then
		:
	elif grep -q 'HTTP 404' <<<"$cmp"; then
		cmp=missing
	else
		echo "::error::could not compare $sha with $branch: $cmp"; exit 1
	fi
	case "$cmp" in
		identical | behind) ;;
		*) echo "Skipped artifact $id: run $run_id's commit is not on $branch ($cmp)"; skipped=$((skipped + 1)); continue ;;
	esac
	downloads=$((downloads + 1))
	[ "$downloads" -le 5 ] || break
	gh api "repos/${GITHUB_REPOSITORY}/actions/artifacts/${id}/zip" >"$work/artifact.zip" \
		|| { echo "::error::could not download artifact $id ($name)"; exit 1; }
	rm -f "$work/findings.json"
	# One member read by name: nothing else in the zip is extracted.
	if ! unzip -p "$work/artifact.zip" findings.json >"$work/findings.json" 2>/dev/null; then
		echo "::warning::artifact $id ($name) has no findings.json; skipped"
		continue
	fi
	if [ "$(jq -r '.channel // ""' "$work/findings.json" 2>/dev/null)" = "$channel" ]; then
		mv "$work/findings.json" "$out/findings.json"
		echo "Comparing with artifact $name of run $run_id"
		found=true
		break
	fi
done <<<"$ids"

if [ "$found" = false ] && [ "$downloads" -gt 0 ]; then
	echo "::warning::none of the newest artifacts named $name has a findings.json of channel '$channel'; nothing to compare with"
elif [ "$found" = false ] && [ "$skipped" -gt 0 ]; then
	echo "::warning::$skipped artifact(s) named $name came from runs this baseline does not trust (not a push, schedule or workflow_dispatch run of $workflow, calling scan.yml, on $branch); nothing to compare with"
elif [ "$found" = false ]; then
	echo "No previous scan: no artifact $name from a run on $branch; nothing to compare with"
fi
echo "found=$found" >>"${GITHUB_OUTPUT:-/dev/null}"
