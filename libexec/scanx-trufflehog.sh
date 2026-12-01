#!/bin/sh
# TruffleHog for scanx: `scanx scan trufflehog [staged]` and the pre-commit
# hook. Run by Makefile.scanners' sec/scan/trufflehog targets, which have
# already made sure the scanner image is here and current.
#
#   tree    the files in the current directory, as on disk
#   staged  what the next commit would add: the staged version of each
#           changed file, findings only on the lines it adds
#
# Exit status: 0 nothing found, 1 findings, 2 the scan itself failed.
#
# Environment (from the Makefile): GHST_DOCKER, GHST_IMAGE, GHST_DOCKER_OPTS,
# GHST_REPORT_OUT, SCANX_HOME; GHST_FINDINGS_EXIT, the status for findings
# (default 1; the hook sets 0 and reads the report).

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
# It holds the staged files, which are the developer's own, and the diff.
scratch_base=$HOME/.cache/gh-security-toolkit/scratch
mkdir -p "$scratch_base"
work=$(mktemp -d "$scratch_base/trufflehog.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 700 "$work"
mkdir "$work/meta"

if [ "$mode" = staged ]; then
	git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not inside a git working tree"
	top=$(git rev-parse --show-toplevel)
	cd "$top"
	# Settings a developer may have that change what git diff prints, set
	# back to the defaults this script parses.
	gd() {
		git -c core.quotePath=true -c diff.relative=false -c diff.noprefix=false \
			diff --cached -M --diff-filter=ACMR --no-color --no-ext-diff --no-textconv "$@"
	}
	if gd --quiet; then
		echo "✅ TruffleHog: nothing staged to scan" >&2
		exit 0
	fi
	mkdir "$work/files"
	# The index's version of each file, not the working tree's: that is what
	# the commit will contain. Paths go NUL-separated end to end.
	gd --name-only -z | git checkout-index --prefix="$work/files/" -z --stdin
	gd -U0 --src-prefix=a/ --dst-prefix=b/ >"$work/meta/staged.diff"
	gd --numstat -z >"$work/meta/staged.numstat"
	scan_dir=$work/files
else
	top=$(pwd -P)
	scan_dir=$top
fi
case $scan_dir$out in *:*) die "a path with ':' in it cannot be mounted by docker: $scan_dir, $out" ;; esac

# The project's ignore file, the one actions/scanner/trufflehog reads: regexes
# against the path from the repository root. Comments and blank lines are
# dropped; TruffleHog would take them for patterns.
{
	if [ "$mode" = tree ]; then
		echo '^\.git/'
		echo '^\.scanx/'
	fi
	if [ -f "$top/.trufflehogignore" ]; then
		grep -v -E '^[[:space:]]*(#|$)' "$top/.trufflehogignore" || true
	fi
} >"$work/meta/exclude"
if [ -f "$top/.trufflehogignore" ]; then
	echo "ℹ️  Using .trufflehogignore" >&2
fi

# Inside the container: TruffleHog's raw output, which has the secrets in it,
# goes to the container's /tmp (a tmpfs) and is gone when it exits. Only the
# report trufflehog-report.py writes reaches the host. The image's Python is
# Semgrep's, versioned in its name (python3.14), so it is found by pattern.
# --no-verification and --network=none: nothing found is sent anywhere.
# shellcheck disable=SC2016 # expanded by the container's sh, not this one
inner='
trufflehog filesystem . --json --no-update --no-verification \
	--results=verified,unverified,unknown --exclude-paths=/meta/exclude \
	>/tmp/raw 2>/tmp/log && rc=0 || rc=$?
py=""
for p in /usr/bin/python3 /usr/bin/python3.[0-9]*; do
	if [ -x "$p" ]; then py=$p; break; fi
done
[ -n "$py" ] || { echo "❌ the scanner image has no Python for the report" >&2; exit 2; }
exec "$py" -I /tool/trufflehog-report.py "$0" "$rc" /tmp/raw /tmp/log "/out/$1" \
	/meta/staged.diff /meta/staged.numstat
'
echo "🔍 Scanning $([ "$mode" = staged ] && echo "staged changes" || echo "$top") for secrets with TruffleHog..." >&2
# shellcheck disable=SC2086 # GHST_DOCKER_OPTS is a list of options
"$GHST_DOCKER" run $GHST_DOCKER_OPTS \
	-v "$scan_dir":/scan:ro -v "$work/meta":/meta:ro \
	-v "$SCANX_HOME/libexec":/tool:ro -v "$out":/out -w /scan \
	--entrypoint sh "$GHST_IMAGE" -c "$inner" "$mode" "$report_name" && rc=0 || rc=$?
case $rc in
	0) ;;
	1)
		# The hook reads the count from the report and says so itself;
		# make's "Error 1" line under its message would only be noise.
		rc=${GHST_FINDINGS_EXIT:-1}
		;;
	*) rc=2 ;;
esac
[ -s "$out/$report_name" ] && echo "📄 Report (no secret values): $out/$report_name" >&2
exit "$rc"
