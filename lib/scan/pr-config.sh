#!/usr/bin/env bash
#
# On a pull_request run, puts the base commit's scanner configuration back in
# the checkout before anything reads it, and records which configuration
# files the pull request changes.
#
# The scans honour the project's own files: a .semgrep.yaml replaces the
# default rulesets, a trivy.yaml can skip directories or lower severities,
# ignore files drop findings, .gh-security-toolkit/config.yaml chooses
# rulesets. Read from the pull request, they let it pass its own gate: an
# empty .semgrep.yaml and the Semgrep scan finds nothing. Read from the base,
# a change to them takes effect once it is merged, and the run says it is
# there so a reviewer looks at it.
#
# The checkout must be the pull request's merge commit with its parents
# (actions/checkout's default ref with fetch-depth: 2): its first parent is
# the base the merge was made on, its second the pull request's head.
#
# Environment:
#   INPUT_REPO        - the checkout's root
#   INPUT_PR_HEAD     - github.event.pull_request.head.sha; empty: not a
#                       pull_request run, nothing to do
#   INPUT_FROM_BASE   - "true" (default): restore the base's files; "false":
#                       only report the changes
#   INPUT_ARTIFACT    - "true": the scanned files come from an artifact, not
#                       this checkout (security-scan.yml with fs-artifact).
#                       The checkout's files are still restored, for
#                       config.yaml and the Trivy config it names, but the
#                       artifact's own configuration is its builder's
#   INPUT_OUTPUT      - where to write the result as JSON, read by scan.sh
#                       (INPUT_PR_CONFIG) into manifest.json

set -euo pipefail

die() {
	echo "::error::$*" >&2
	exit 1
}

[ -n "${INPUT_PR_HEAD:-}" ] || exit 0
[[ $INPUT_PR_HEAD =~ ^[0-9a-f]{40}$ ]] || die "unexpected pull request head '$INPUT_PR_HEAD'"
out=${INPUT_OUTPUT:?}
from_base=${INPUT_FROM_BASE:-true}
case "$from_base" in true | false) ;; *) die "pr-config-from-base must be true or false" ;; esac

write() { # from_base base changed-json note
	jq -n --argjson from_base "$1" --arg base "$2" --argjson changed "$3" --arg note "$4" \
		'def opt: if . == "" then null else . end;
		 {from_base: $from_base, base_commit: ($base | opt), changed: $changed, note: ($note | opt)}' >"$out"
}
note() {
	echo "::warning::$1" >&2
	write false "" null "$1"
	exit 0
}

repo=$(cd "${INPUT_REPO:?}" && pwd -P)
g() { git -c safe.directory="$repo" -C "$repo" "$@"; }

g rev-parse --git-dir >/dev/null 2>&1 \
	|| note "The files to scan have no git history, so their scanner configuration was not compared with the base."
second=$(g rev-parse -q --verify 'HEAD^2^{commit}' 2>/dev/null || true)
[ "$second" = "$INPUT_PR_HEAD" ] \
	|| note "The checkout is not the pull request's merge commit with its parents (fetch-depth: 2), so its scanner configuration was not compared with the base."
base=$(g rev-parse --verify 'HEAD^1^{commit}')

# Files the scans read, wherever they are in the repository: the scanned path
# may be a subdirectory, and a trivy.yaml there is as much a configuration as
# one at the root. Plus the Trivy config the base's config.yaml names.
names=' trivy.yaml .trivy.yaml .trivyignore .trivyignore.yaml .semgrep.yaml .semgrep.yml .semgrepignore .trufflehogignore '
named=""
if g cat-file -e "$base:.gh-security-toolkit/config.yaml" 2>/dev/null; then
	command -v yq >/dev/null || die "reading .gh-security-toolkit/config.yaml needs yq on the runner"
	named=$(g show "$base:.gh-security-toolkit/config.yaml" | yq -r '.scanning.trivy.config // ""' 2>/dev/null || true)
fi

changed=()
while IFS= read -r -d '' p; do
	case "$names" in *" ${p##*/} "*) ;; *)
		[ "$p" = .gh-security-toolkit/config.yaml ] || [ "$p" = "$named" ] || continue ;;
	esac
	changed+=("$p")
done < <(g diff --no-renames --name-only -z "$base" HEAD --)

changed_json=$(printf '%s\0' "${changed[@]}" | jq -R -s -c 'split("\u0000") | map(select(. != ""))')

artifact_note=""
[ "${INPUT_ARTIFACT:-false}" != true ] \
	|| artifact_note="The scanned files came from an artifact: only .gh-security-toolkit/config.yaml and the Trivy config it names are the base's; configuration files inside the artifact are whatever its build put there."

if [ "${#changed[@]}" -eq 0 ]; then
	write "$from_base" "$base" "$changed_json" "$artifact_note"
	exit 0
fi

list=$(printf '%s, ' "${changed[@]}")
list=${list%, }
if [ "$from_base" = false ]; then
	echo "::warning::This pull request changes scanner configuration: $list. pr-config-from-base is false, so the scans use the pull request's." >&2
	write false "$base" "$changed_json" ""
	exit 0
fi

for p in "${changed[@]}"; do
	if g cat-file -e "$base:$p" 2>/dev/null; then
		g restore --source="$base" --worktree -- "$p"
	else
		rm -f -- "$repo/$p"
	fi
done
echo "::warning::This pull request changes scanner configuration: $list. The scans use the base commit's ($base); the change applies once merged.${artifact_note:+ $artifact_note}" >&2
write true "$base" "$changed_json" "$artifact_note"
