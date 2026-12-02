#!/usr/bin/env bash
#
# End-to-end test of `scanx hook` and `scanx scan trufflehog`: a throwaway
# repository, the hook installed, and commits with fake secrets in it.
#
# Usage: test-scanx-hook.sh <toolkit checkout>
#
# The fake secrets are put together at run time, so this file has none a
# scanner (or GitHub's push protection) would find. None was ever valid.

set -uo pipefail

toolkit=$(cd "$1" && pwd -P)
export PATH="$toolkit/bin:$PATH"
# Under $HOME, which Docker can mount everywhere this runs.
repo=$HOME/.cache/scanx-hook-test/repo
out=$HOME/.cache/scanx-hook-test/out.txt
rm -rf "$repo"
mkdir -p "$repo"
cd "$repo" || exit 1
git init -q -b main
git config user.email test@example.invalid
git config user.name test
git config commit.gpgsign false

gh_token="ghp_""wWPw5k4aXcaT4fNP0UcnZwJUVFk6LO0pINUx"
aws_id="AKIA""QYLPMN5HHHFPZAM2"
aws_secret="1tUm636uS1yOEcfP5pvf""qJ/ml36mF7AkyHsEU0IU"
pg_url="postgres://app:Pr0dPassw0rd""Xyz@db.internal:5432/app"
values=("$gh_token" "$aws_secret" "Pr0dPassw0rdXyz" "BEGIN RSA PRIVATE")

# Strict throughout: a scan that fails then blocks, so an "expect 0" case
# cannot pass on a crash that only warned.
export SCANX_HOOK_STRICT=1

failures=0
fail() {
	echo "::error::$*"
	sed 's/^/    | /' "$out"
	failures=$((failures + 1))
}
# commit <expected exit> <description> [git commit args...]
commit() {
	local want=$1 what=$2
	shift 2
	git commit -q "$@" >"$out" 2>&1
	local got=$?
	echo "--- $what: exit $got"
	[ "$got" = "$want" ] || fail "$what: expected exit $want, got $got"
	for v in "${values[@]}"; do
		if grep -qF -- "$v" "$out"; then fail "$what: a secret value reached the output"; fi
	done
}
expect_out() {
	grep -qF -- "$1" "$out" || fail "expected in the output: $1"
}

scanx hook install || fail "scanx hook install failed"
grep -qF "scanx hook install" .git/hooks/pre-commit || fail "no hook written"

echo "# app" >README.md
git add README.md
commit 0 "clean first commit" -m init
expect_out "no secrets found"

echo "GH = \"$gh_token\"" >first.py
git add first.py
commit 1 "a token" -m token
expect_out "Github  first.py:1"
expect_out "Commit blocked: 1 potential secret"
git rm -q --cached first.py
rm -f first.py

printf 'aws.accessKeyId=%s\naws.secretAccessKey=%s\n' "$aws_id" "$aws_secret" >app.properties
openssl genrsa 2048 2>/dev/null >deploy_key
git add app.properties deploy_key
# The working tree no longer has them; the index, which is what is
# committed, still does.
: >app.properties
commit 1 "AWS key and private key, staged only" -m keys
expect_out "AWS  app.properties:1"
expect_out "PrivateKey  deploy_key:1"
git reset -q
rm -f app.properties deploy_key

echo "GH = \"$gh_token\"  # trufflehog:ignore" >ignored.py
mkdir -p local
echo "url=$pg_url" >local/dev.env
printf '%s\n' '# local only' '^local/' >.trufflehogignore
git add ignored.py local .trufflehogignore
commit 0 "inline ignore and .trufflehogignore" -m ignores

echo "url=$pg_url" >legacy.env
git add legacy.env
git commit -q --no-verify -m "an old secret, committed past the hook"
echo "debug=true" >>legacy.env
commit 0 "a line added to a file with an old secret" -am touch

echo "url2=${pg_url/app:/svc:}" >>legacy.env
commit 1 "a secret added with commit -a" -am more
expect_out "legacy.env:3"
git checkout -q legacy.env

name=$'we ird\tname"\xc3\xa4.txt'
printf 'GH = "%s"\n+++ b/fake\n' "$gh_token" >"$name"
git add -- "$name"
commit 1 "a file name git has to quote" -m weird
expect_out "Commit blocked: 1 potential secret"
git rm -q --cached -- "$name"
rm -f -- "$name"

git mv legacy.env renamed.env
commit 0 "a rename adds nothing" -m rename

# The value counts, not the line: a rotated AWS secret keeps its key ID line,
# which is where TruffleHog reports the pair.
aws_old="1tUm636uS1yOEcfP5pvf""qJ/ml36mF7AkyHsEU0IV"
printf 'aws.accessKeyId=%s\naws.secretAccessKey=%s\n' "$aws_id" "$aws_old" >aws.properties
git add aws.properties
git commit -q --no-verify -m "an old AWS pair, committed past the hook"
printf 'aws.accessKeyId=%s\naws.secretAccessKey=%s\n' "$aws_id" "$aws_secret" >aws.properties
git add aws.properties
commit 1 "a rotated AWS secret, key ID line unchanged" -m rotate
expect_out "AWS  aws.properties:1"
git rm -q -f aws.properties
git commit -q --no-verify -m "drop aws.properties"

# A symlink that becomes a file (type change, T).
ln -s README.md cfg
git add cfg
git commit -q --no-verify -m "a symlink"
rm cfg
echo "GH = \"$gh_token\"" >cfg
git add cfg
commit 1 "a symlink replaced by a file with a token" -m typechange
expect_out "Github  cfg:1"
rm -f cfg
git checkout -q HEAD -- cfg

# Nothing to scan is a clean result, even strict.
SCANX_HOOK_STRICT=1 commit 0 "a reword with nothing staged, strict" --amend -m reworded
expect_out "nothing staged to scan"

# A smudge filter must not change what is scanned: the raw blob is.
printf '*.cfg filter=hdr\n' >.gitattributes
git config filter.hdr.clean cat
git config filter.hdr.smudge "sed '1i # header'"
echo "GH = \"$gh_token\"" >app.cfg
git add .gitattributes app.cfg
commit 1 "a file behind a smudge filter" -m smudge
expect_out "Github  app.cfg:1"
git rm -q --cached .gitattributes app.cfg
rm -f .gitattributes app.cfg
git config --unset filter.hdr.clean
git config --unset filter.hdr.smudge

# A name that is not UTF-8.
latin=$'caf\xe9.py'
echo "GH = \"$gh_token\"" >"$latin"
git add -- "$latin"
commit 1 "a file name that is not UTF-8" -m latin1
expect_out "Commit blocked: 1 potential secret"
git rm -q --cached -- "$latin"
rm -f -- "$latin"

# A conflicted merge, concluded by git commit (which runs pre-commit): the
# other branch's committed secret is not this commit's.
echo base >conflict.txt
git add conflict.txt
git commit -q --no-verify -m base
git checkout -q -b other
echo "url=${pg_url/app:/other:}" >other.env
echo theirs >conflict.txt
git add other.env conflict.txt
git commit -q --no-verify -m "other branch, with a secret"
git checkout -q main
echo ours >conflict.txt
git commit -q --no-verify -am ours
git merge -q other >/dev/null 2>&1 && fail "the merge was expected to conflict"
echo merged >conflict.txt
git add conflict.txt
commit 0 "a merge bringing in the other branch's committed secret" --no-edit
git rm -q other.env
git commit -q --no-verify -m "drop other.env"

# ...but a secret the resolution itself adds is the merge's.
git checkout -q -b other2
echo theirs2 >conflict.txt
git commit -q --no-verify -am theirs2
git checkout -q main
echo ours2 >conflict.txt
git commit -q --no-verify -am ours2
git merge -q other2 >/dev/null 2>&1 && fail "the merge was expected to conflict"
echo "GH = \"$gh_token\"" >conflict.txt
git add conflict.txt
commit 1 "a merge whose resolution adds a token" --no-edit
expect_out "Github  conflict.txt:1"
echo merged2 >conflict.txt
git add conflict.txt
git commit -q --no-verify --no-edit

# A committed secret moved from a deleted file to a new, different one.
printf 'aws.accessKeyId=%s\naws.secretAccessKey=%s\n' "$aws_id" "$aws_old" >a.properties
git add a.properties
git commit -q --no-verify -m "a.properties"
git rm -q a.properties
printf '# moved here\n# with enough new lines\n# that git does not\n# call it a rename\n# at all\naws.accessKeyId=%s\naws.secretAccessKey=%s\n' "$aws_id" "$aws_old" >b.properties
git add b.properties
commit 0 "a committed secret moved to another file" -m move
git rm -q b.properties
git commit -q --no-verify -m "drop b.properties"

# Submodule pointers: nothing of this repository's to read, and no fetch.
sub1=$(git rev-parse HEAD~1)
sub2=$(git rev-parse HEAD~2)
git update-index --add --cacheinfo "160000,$sub1,sub"
SCANX_HOOK_STRICT=1 commit 0 "a submodule added, strict" -m submodule
git update-index --cacheinfo "160000,$sub2,sub"
SCANX_HOOK_STRICT=1 commit 0 "a submodule bumped, strict" -m bump
git rm -q --cached sub
git commit -q --no-verify -m "drop sub"

# An unanchored pattern matches below the trees the scan uses, not across
# their names: "n/" must not exclude everything.
cp .trufflehogignore ignore.saved
echo 'n/' >>.trufflehogignore
echo "GH = \"$gh_token\"" >token.py
git add .trufflehogignore token.py
commit 1 "an unanchored pattern does not hide other files" -m unanchored
expect_out "token.py:1"
git rm -q --cached token.py
rm -f token.py

# A pattern with ^ inside it means what it means for the repository.
cp ignore.saved .trufflehogignore
echo '(^|/)vendored/' >>.trufflehogignore
mkdir -p vendored
echo "GH = \"$gh_token\"" >vendored/lib.py
git add .trufflehogignore vendored
commit 0 "a pattern anchored inside a group" -m anchored
expect_out "no secrets found"
git rm -q -r --cached vendored
rm -rf vendored

# A pattern naming a directory leaves out what is below it, as in CI.
cp ignore.saved .trufflehogignore
echo '^fixtures$' >>.trufflehogignore
mkdir -p fixtures/deep
echo "GH = \"$gh_token\"" >fixtures/deep/t.py
git add .trufflehogignore fixtures
commit 0 "a pattern naming a directory" -m dirpattern
git rm -q -r --cached fixtures
rm -rf fixtures

# An RE2-only failure is caught even when every staged file is ignored.
cp ignore.saved .trufflehogignore
echo 'local/(?!z)' >>.trufflehogignore
mkdir -p local
echo "x = 1" >local/more.env
git add .trufflehogignore local/more.env
commit 1 "an RE2-invalid pattern, only ignored files staged" -m onlyignored
expect_out "invalid pattern"
git rm -q --cached local/more.env
rm -f local/more.env

# An invalid pattern blocks rather than turning the hook off: one neither
# takes, and one Python takes but TruffleHog's RE2 does not.
for bad in 'local/[' 'local/(?!z)'; do
	cp ignore.saved .trufflehogignore
	echo "$bad" >>.trufflehogignore
	echo "x = 1" >plain.txt
	git add .trufflehogignore plain.txt
	commit 1 "an invalid .trufflehogignore pattern: $bad" -m badignore
	expect_out "invalid pattern"
	git rm -q --cached plain.txt
	rm -f plain.txt
done
mv ignore.saved .trufflehogignore
git add .trufflehogignore

echo "y=2" >y.txt
git add y.txt
SCANX_HOOK_STRICT=0 __GHST_DOCKER_CMD=/nonexistent/docker commit 0 "no Docker: warns, commits" -m nodocker
expect_out "could NOT be scanned"
echo "z=3" >z.txt
git add z.txt
SCANX_HOOK_STRICT=1 __GHST_DOCKER_CMD=/nonexistent/docker commit 1 "no Docker, strict: blocks" -m strict
git reset -q

echo "--- scanx scan trufflehog (working tree)"
scanx scan trufflehog >"$out" 2>&1
rc=$?
[ "$rc" = 2 ] || fail "working tree scan: expected exit 2, got $rc"
expect_out "Postgres  renamed.env:1"
grep -q '"findings_count": 1,' .scanx/trufflehog.json || fail "working tree report: wrong count"

if find "$HOME/.cache/gh-security-toolkit/scratch" -mindepth 1 2>/dev/null | grep -q .; then
	fail "scratch files were left behind"
fi
for v in "${values[@]}"; do
	if grep -rqF -- "$v" .scanx; then fail "a secret value reached .scanx/"; fi
done

scanx hook uninstall || fail "scanx hook uninstall failed"
[ ! -e .git/hooks/pre-commit ] || fail "hook still there"

printf '#!/bin/sh\nexit 0\n' >.git/hooks/pre-commit
if scanx hook install >"$out" 2>&1; then fail "a hook not scanx's was overwritten"; fi
grep -q 'exit 0' .git/hooks/pre-commit || fail "the existing hook was changed"

if [ "$failures" -gt 0 ]; then
	echo "::error::$failures check(s) failed"
	exit 1
fi
echo "✅ all checks passed"
