#!/usr/bin/env python3
"""Point the documentation's examples at a published release.

    update-doc-pins.py 3.0.0

The examples pin the toolkit by commit, with the release after it:

    uses: Avarko/gh-security-toolkit/.github/workflows/scan.yml@<commit>  # v3.0.0

A release's commit exists only once it is merged and tagged, so the release
pull request cannot name it. Run this after "[Internal] Release workflows" has
released v<version>, and open a pull request with the result. It rewrites, in
every tracked Markdown file, each `uses:` of this repository that is pinned
by a full commit SHA or by the placeholder "<release commit>" (used for an
example of something not yet released), and leaves `@v3`, `@main` and
anything else alone. The commit comes from the tag, fetched from origin, so
the examples can only name a version that has been tagged.

See SECURITY.md, section 6.
"""
import os
import re
import subprocess
import sys

VERSION = re.compile(r"^3\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
PIN = re.compile(
    r"^([ \t]*(?:-[ \t]*)?uses:[ \t]*Avarko/gh-security-toolkit(?:/[A-Za-z0-9._/-]+)?@)"
    r"(?:[0-9a-f]{40}|<release commit>)"
    r"(?:[ \t]+#[ \t]*v[0-9a-z.-]+)?[ \t]*(\r?)$",
    re.MULTILINE,
)
# What a reader would take for such a pin, in any spelling: what PIN leaves
# is reported, not silently kept.
LOOKS_PINNED = re.compile(r"gh-security-toolkit[^\s@]*@(?:[0-9a-fA-F]{40}|<release commit>)", re.IGNORECASE)


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def fail(message, error):
    detail = (error.stderr or "").strip()
    sys.exit(f"{message}\n{detail}" if detail else message)


def main(argv):
    if len(argv) != 1 or not VERSION.match(argv[0]):
        sys.exit(__doc__)
    tag = f"v{argv[0]}"
    # From the top of the clone: ls-files lists only what is below the
    # current directory.
    os.chdir(git("rev-parse", "--show-toplevel").strip())
    try:
        # +: origin's tag wins over a stale local one of the same name.
        git("fetch", "-q", "origin", f"+refs/tags/{tag}:refs/tags/{tag}")
    except subprocess.CalledProcessError as error:
        fail(f"could not fetch {tag} from origin (not released yet, or origin unreachable):", error)
    commit = git("rev-parse", f"{tag}^{{commit}}").strip()
    # The newest release only: a placeholder stands for a release that does
    # not exist yet, and an older one would not have what its example uses.
    remote = git("ls-remote", "--tags", "--refs", "origin", "refs/tags/v3.*.*")
    versions = [line.rsplit("/", 1)[-1][1:] for line in remote.splitlines()]
    newest = max((v for v in versions if VERSION.match(v)),
                 key=lambda v: tuple(map(int, v.split("."))))
    if argv[0] != newest:
        sys.exit(f"{tag} is not the newest release on origin ({'v' + newest}); "
                 "the examples follow the newest")

    changed = 0
    for path in git("ls-files", "-z", "--", "*.md").split("\0"):
        if not path:
            continue
        with open(path, encoding="utf-8", newline="") as handle:
            text = handle.read()
        new = PIN.sub(lambda m: f"{m.group(1)}{commit}  # {tag}{m.group(2)}", text)
        for number, line in enumerate(new.split("\n"), 1):
            if LOOKS_PINNED.search(line) and f"@{commit}  # {tag}" not in line:
                print(f"  {path}:{number}: left as it is, in a form this script does not rewrite: {line.strip()}")
        if new != text:
            with open(path, "w", encoding="utf-8", newline="") as handle:
                handle.write(new)
            changed += 1
            print(f"  {path}")
    print(f"{changed} file(s) now pin {tag} ({commit}).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
