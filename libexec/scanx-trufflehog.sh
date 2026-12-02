#!/bin/sh
# TruffleHog for scanx: `scanx scan trufflehog [staged]` and the pre-commit
# hook. Run by Makefile.scanners' sec/scan/trufflehog targets, which have
# already made sure the scanner image is here and current.
#
#   tree    the files in the current directory, as on disk
#   staged  what the next commit adds: the index's version of each changed
#           file, findings only for values none of the commit's parents has
#
# The scanning and the comparison happen in the container, in
# trufflehog-report.py. For a staged scan the files go to it on stdin, as
# git's raw objects: one stream, nothing for Docker's file sharing to carry,
# and the index's version whatever filters the checkout has. What this
# script keeps in its scratch directory is paths and object names.
#
# Exit status: 0 nothing found, 1 findings, 2 the scan itself failed.
#
# Environment (from the Makefile): GHST_DOCKER, GHST_IMAGE, GHST_DOCKER_OPTS,
# GHST_REPORT_OUT, SCANX_HOME; GHST_FINDINGS_EXIT, the status for findings
# (default 1); GHST_STATUS_FILE, where to write the number of findings once
# the scan has run (the hook reads it).

set -eu

mode=${1:-tree}
die() {
	echo "❌ $*" >&2
	exit 2
}
case $mode in tree | staged) ;; *) die "unknown TruffleHog scan '$mode' (tree, staged)" ;; esac
: "${GHST_DOCKER:?}" "${GHST_IMAGE:?}" "${GHST_REPORT_OUT:?}" "${SCANX_HOME:?}"

report_name=trufflehog.json
[ "$mode" = staged ] && report_name=trufflehog-staged.json
mkdir -p "$GHST_REPORT_OUT"
[ -e "$GHST_REPORT_OUT/.gitignore" ] || echo '*' >"$GHST_REPORT_OUT/.gitignore"
out=$(cd "$GHST_REPORT_OUT" && pwd -P)
rm -f "$out/$report_name"

# Scratch space Docker can mount: under $HOME, which every Docker runtime
# shares with its VM (Colima does not share /var/folders, macOS's TMPDIR).
scratch_base=$HOME/.cache/gh-security-toolkit/scratch
mkdir -p "$scratch_base"
work=$(mktemp -d "$scratch_base/trufflehog.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'exit 143' TERM
chmod 700 "$work"
mkdir "$work/meta" "$work/status"
# The report script is copied next to the scan's other inputs rather than
# mounted from the toolkit clone, which may be somewhere Docker's VM does
# not share.
cp "$SCANX_HOME/libexec/trufflehog-report.py" "$work/meta/"

finish() {
	# A number of findings, or bad-ignore; nothing when the scan did not run.
	if [ -n "${GHST_STATUS_FILE:-}" ] && [ -s "$work/status/count" ]; then
		cp "$work/status/count" "$GHST_STATUS_FILE"
	fi
	if [ -s "$out/$report_name" ]; then
		echo "📄 Report (no secret values): $out/$report_name" >&2
	fi
	exit "$1"
}

if [ "$mode" = staged ]; then
	git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not inside a git working tree"
	top=$(git rev-parse --show-toplevel)
	cd "$top"
	# Settings a developer may have that change what git diff prints, set
	# back to the defaults trufflehog-report.py parses. T: a symlink that
	# became a file is a new file.
	gd() {
		git -c core.quotePath=true -c diff.relative=false \
			diff --cached -M --diff-filter=ACMRT --no-color --no-ext-diff --no-textconv \
			--no-abbrev "$@"
	}
	if gd --quiet; then
		# A reword, a deletion, an empty commit: nothing to scan, and that
		# is a result.
		printf '{\n  "format_version": "1",\n  "tool": "trufflehog",\n  "mode": "staged",\n  "findings_count": 0,\n  "findings": []\n}\n' >"$out/$report_name"
		echo 0 >"$work/status/count"
		echo "✅ TruffleHog: nothing staged to scan" >&2
		finish 0
	fi
	# Each parent's version is scanned too: what the commit adds is what
	# none of them has. One parent normally, the MERGE_HEADs too in a merge.
	# Deletions too (D), for the parents' side only: a committed secret
	# moved from a deleted file to a new one is not new.
	gd --raw --diff-filter=ACDMRT >"$work/meta/side0"
	merge_heads=$(git rev-parse --git-path MERGE_HEAD)
	if [ -f "$merge_heads" ]; then
		i=1
		while read -r sha; do
			gd --raw --diff-filter=ACDMRT "$sha" >"$work/meta/side$i"
			i=$((i + 1))
		done <"$merge_heads"
	fi
	# Object names, one record per line (paths are quoted, so none of them
	# breaks a line): ":mode mode sha sha status". Not a submodule's commit
	# (mode 160000): it is not in this repository, and a partial clone
	# would go and fetch it, during a commit.
	cut -f1 "$work/meta"/side* | awk '{
		if ($1 != ":160000") print $3
		if ($2 != "160000") print $4
	}' | grep -v -E '^0+$' | sort -u >"$work/meta/objects"
	# The ignore file the commit will have, not the working tree's.
	ignore_cmd="git cat-file blob :.trufflehogignore"
	scan_mount=""
else
	top=$(pwd -P)
	ignore_cmd="cat .trufflehogignore"
	scan_mount=$top
fi
case $scan_mount$out$work in *:*) die "a path with ':' in it cannot be mounted by docker: $scan_mount $out $work" ;; esac

# The project's ignore file, the one the reworked actions/scanner/trufflehog reads: regexes
# against the path from the repository root. Comments and blank lines are
# dropped; TruffleHog would take them for patterns.
{
	if [ "$mode" = tree ]; then
		echo '^\.git/'
		echo '^\.scanx/'
	fi
	if ignores=$($ignore_cmd 2>/dev/null); then
		echo "ℹ️  Using .trufflehogignore" >&2
		printf '%s\n' "$ignores" | grep -v -E '^[[:space:]]*(#|$)' || true
	fi
} >"$work/meta/exclude"

# The image's Python is Semgrep's, versioned in its name (python3.14), so it
# is found by pattern. --network=none, and no verification in the report
# script: nothing found is sent anywhere.
# shellcheck disable=SC2016 # expanded by the container's sh, not this one
inner='
py=""
for p in /usr/bin/python3 /usr/bin/python3.[0-9]*; do
	if [ -x "$p" ]; then py=$p; break; fi
done
[ -n "$py" ] || { echo "❌ the scanner image has no Python for the report" >&2; exit 2; }
exec "$py" -I /meta/trufflehog-report.py "$0" "/out/$1" /status/count
'
echo "🔍 Scanning $([ "$mode" = staged ] && echo "staged changes" || echo "$top") for secrets with TruffleHog..." >&2
rc=0
if [ "$mode" = staged ]; then
	# GIT_NO_LAZY_FETCH: in a partial clone a parent's blob may be missing,
	# and fetching it here is not wanted; the report script counts on fewer
	# known values instead. (Rename detection in the git diff above may
	# still fetch, as any git diff there would.)
	# shellcheck disable=SC2086 # GHST_DOCKER_OPTS is a list of options
	GIT_NO_LAZY_FETCH=1 git cat-file --batch <"$work/meta/objects" \
		| "$GHST_DOCKER" run -i $GHST_DOCKER_OPTS \
			-v "$work/meta":/meta:ro -v "$work/status":/status -v "$out":/out -w /tmp \
			--entrypoint sh "$GHST_IMAGE" -c "$inner" staged "$report_name" || rc=$?
else
	# shellcheck disable=SC2086 # GHST_DOCKER_OPTS is a list of options
	"$GHST_DOCKER" run $GHST_DOCKER_OPTS \
		-v "$scan_mount":/scan:ro -v "$work/meta":/meta:ro -v "$work/status":/status \
		-v "$out":/out -w /scan \
		--entrypoint sh "$GHST_IMAGE" -c "$inner" tree "$report_name" </dev/null || rc=$?
fi
case $rc in
	0) ;;
	# The hook reads the count and says so itself; make's "Error 1" line
	# under its message would only be noise.
	1) rc=${GHST_FINDINGS_EXIT:-1} ;;
	*) rc=2 ;;
esac
finish "$rc"
