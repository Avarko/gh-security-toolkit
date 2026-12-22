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
#   INPUT_REPO_IS_ARTIFACT
#                     - "true": INPUT_REPO is itself the artifact (scan.yml
#                       with fs-artifact). Its build wrote it, a .git in it
#                       included, so nothing in it is compared.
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

[ "${INPUT_REPO_IS_ARTIFACT:-false}" != true ] \
	|| note "The files to scan came from an artifact, so their scanner configuration was not compared with the base."

repo=$(cd "${INPUT_REPO:?}" && pwd -P)
g() { git -c safe.directory="$repo" -C "$repo" "$@"; }

g rev-parse --git-dir >/dev/null 2>&1 \
	|| note "The files to scan have no git history, so their scanner configuration was not compared with the base."
second=$(g rev-parse -q --verify 'HEAD^2^{commit}' 2>/dev/null || true)
[ "$second" = "$INPUT_PR_HEAD" ] \
	|| note "The checkout is not the pull request's merge commit with its parents (fetch-depth: 2), so its scanner configuration was not compared with the base."
base=$(g rev-parse --verify 'HEAD^1^{commit}')

# A repository path as git names it: no leading ./, no // or /./, .. resolved,
# nothing outside the repository. Prints nothing for a path that leaves it.
norm() {
	local p=$1 out="" part
	case "$p" in /*) return 0 ;; esac
	local IFS=/
	for part in $p; do
		case "$part" in
			"" | .) ;;
			..)
				[ -n "$out" ] || return 0
				case "$out" in */*) out=${out%/*} ;; *) out="" ;; esac ;;
			*) out=${out:+$out/}$part ;;
		esac
	done
	printf '%s' "$out"
}

# Files the scans read by default, wherever they are in the repository: the
# scanned path may be a subdirectory, and a trivy.yaml there is as much a
# configuration as one at the root. trivy-secret.yaml is Trivy's default
# --secret-config, which can disable secret rules. Plus the Trivy config the
# base's config.yaml names.
names=' trivy.yaml .trivy.yaml trivy-secret.yaml .trivyignore .trivyignore.yaml .semgrep.yaml .semgrep.yml .semgrepignore .trufflehogignore '
watched=(.gh-security-toolkit/config.yaml)
if g cat-file -e "$base:.gh-security-toolkit/config.yaml" 2>/dev/null; then
	command -v yq >/dev/null || die "reading .gh-security-toolkit/config.yaml needs yq on the runner"
	named=$(g cat-file blob "$base:.gh-security-toolkit/config.yaml" | yq -r '.scanning.trivy.config // ""' 2>/dev/null || true)
	if [ -n "$named" ]; then
		n=$(norm "$named")
		if [ -n "$n" ]; then watched+=("$n"); else echo "::warning::scanning.trivy.config '$named' is not a path inside the repository" >&2; fi
	fi
fi
# Symlinks fail closed. A configuration reached through one (the file
# itself, or a directory on its path, in the base or in the pull request)
# would need every hop compared and restored, and one the pull request adds
# can point anywhere. Rather than follow them, a pull request run refuses.
covered=("${watched[@]}")
links=()
head_links=" "
for rev in "$base" HEAD; do
	while IFS= read -r -d '' entry; do
		p=${entry#*$'\t'}
		if [ "${entry%% *}" = 120000 ]; then
			links+=("$p")
			[ "$rev" != HEAD ] || head_links="$head_links$p "
		fi
		case "$names" in *" ${p##*/} "*) covered+=("$p") ;; esac
	done < <(g ls-tree -r -z "$rev")
done
refused=() base_only=()
for l in "${links[@]}"; do
	for c in "${covered[@]}"; do
		if [ "$c" = "$l" ] || [ "${c#"$l"/}" != "$c" ]; then
			case "$head_links" in *" $l "*) refused+=("$l") ;; *) base_only+=("$l") ;; esac
			break
		fi
	done
done

changed=()
while IFS= read -r -d '' p; do
	hit=""
	case "$names" in *" ${p##*/} "*) hit=1 ;; esac
	for w in "${watched[@]}"; do [ "$p" != "$w" ] || hit=1; done
	[ -z "$hit" ] || changed+=("$p")
done < <(g diff --no-renames --name-only -z "$base" HEAD --)

changed_json=$(printf '%s\0' "${changed[@]}" | jq -R -s -c 'split("\u0000") | map(select(. != ""))')

joined() { printf '%s\n' "$@" | sort -u | paste -sd, - | sed 's/,/, /g'; }
if [ "${#refused[@]}" -gt 0 ] || [ "${#base_only[@]}" -gt 0 ]; then
	msg=""
	[ "${#refused[@]}" -eq 0 ] \
		|| msg="Scanner configuration reached through a symlink in this pull request: $(joined "${refused[@]}"); replace the link with the file."
	[ "${#base_only[@]}" -eq 0 ] \
		|| msg="${msg:+$msg }The base commit has a symlink where this pull request has a file or directory: $(joined "${base_only[@]}"); runs pass once it is merged."
	if [ "$from_base" = true ]; then
		die "$msg A pull request run cannot compare configuration behind a symlink with the base (pr-config-from-base: false only reports)."
	fi
	echo "::warning::$msg Not compared; pr-config-from-base is false." >&2
fi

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

# Every path is checked before anything is written: each directory on it
# that exists in the checkout must be a real directory (no symlink got past
# the check above, but the worktree is what is written to), and a file the
# pull request put where the base has a directory is refused, not replaced.
for p in "${changed[@]}"; do
	d=$repo
	rest=$p
	while [ "${rest#*/}" != "$rest" ]; do
		d=$d/${rest%%/*}
		rest=${rest#*/}
		if [ -L "$d" ] || { [ -e "$d" ] && [ ! -d "$d" ]; }; then
			die "$p: ${d#"$repo"/} is not a directory in this pull request, so the base's file cannot be put back"
		fi
	done
	[ ! -L "$repo/$p" ] || die "$p is a symlink in the checkout"
done

# Written from the base's blobs as they are: no checkout, so no filter or
# working-tree-encoding from the pull request's .gitattributes applies.
for p in "${changed[@]}"; do
	rm -rf -- "${repo:?}/$p"
	if g cat-file -e "$base:$p" 2>/dev/null; then
		case "$p" in */*) mkdir -p -- "$repo/${p%/*}" ;; esac
		g cat-file blob "$base:$p" >"$repo/$p"
	fi
done
echo "::warning::This pull request changes scanner configuration: $list. The scans use the base commit's ($base); the change applies once merged.${artifact_note:+ $artifact_note}" >&2
write true "$base" "$changed_json" "$artifact_note"
