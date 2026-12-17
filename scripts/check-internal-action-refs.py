#!/usr/bin/env python3
"""Keep the toolkit's references to its own actions on one commit.

A composite action that calls a sibling names a ref for it, and that ref is
what runs, whatever the caller pinned. When the siblings were called @main,
someone on security-scan@v1 ran main's copy of everything underneath; when
they were called @v2, a caller who pinned a commit still ran whatever v2
pointed at that day, and an organization that requires actions pinned by SHA
refused them outright, nested calls included. So every internal reference
names one commit by its full SHA: the commit on main a release is prepared
from (its "base"), which carries the same actions as the release itself.

Only one level is allowed. The actions these references name call no sibling
of their own, so the base's copy is the whole of what runs.

    check-internal-action-refs.py            every internal reference names
                                             one full SHA, in HEAD's history
    check-internal-action-refs.py --release  also: the actions it names call
                                             no sibling at that commit, and
                                             nothing that runs differs between
                                             it and HEAD (release.yml runs this)
    check-internal-action-refs.py --set SHA  rewrite every reference to SHA,
                                             for the release pull request

See SECURITY.md, F-6 and section 6.
"""
import glob
import re
import subprocess
import sys

USES = re.compile(r"^(\s*(?:-\s*)?uses:\s*Avarko/gh-security-toolkit/(\S+?))@(\S+)(.*)$")
SHA = re.compile(r"^[0-9a-f]{40}$")
COMMENT = "  # release base, see SECURITY.md section 6"

# Paths whose difference between the base and the release cannot change what
# a nested action runs: the image pin the release pull request sets (read
# only by actions/scan, which no action calls) and documentation.
RELEASE_MAY_CHANGE = re.compile(r"^(actions/scan/image\.ref|.*\.md)$")


def git(*args):
    return subprocess.run(
        ["git", *args], check=True, capture_output=True, text=True
    ).stdout


def files():
    return sorted(
        set(glob.glob("actions/**/action.yml", recursive=True))
        | set(glob.glob(".github/workflows/*.yml"))
    )


def references(text):
    for number, line in enumerate(text.splitlines(), 1):
        match = USES.match(line)
        if match:
            yield number, match.group(2), match.group(3)


def normalized(text):
    return "\n".join(
        USES.sub(lambda m: m.group(1) + "@REF", line) for line in text.splitlines()
    )


def set_refs(sha):
    if not SHA.match(sha):
        sys.exit(f"--set needs a full 40-character commit SHA, not '{sha}'")
    git("cat-file", "-e", f"{sha}^{{commit}}")
    changed = 0
    for path in files():
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().split("\n")
        out = [
            USES.sub(lambda m: f"{m.group(1)}@{sha}{COMMENT}", line) for line in lines
        ]
        if out != lines:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("\n".join(out))
            changed += 1
    print(f"Internal references in {changed} file(s) now name {sha}.")
    return 0


def check(release):
    findings = []
    shas = {}
    for path in files():
        with open(path, encoding="utf-8") as handle:
            for number, action, ref in references(handle.read()):
                if not SHA.match(ref):
                    findings.append(f"{path}:{number}: {action}@{ref} is not a full commit SHA")
                shas.setdefault(ref, []).append(action)

    if len(shas) > 1:
        findings.append(
            "internal references name more than one ref: "
            + ", ".join(f"{ref} ({len(uses)})" for ref, uses in sorted(shas.items()))
        )
    if findings:
        return report(findings)
    if not shas:
        print("No internal action references.")
        return 0

    ((base, actions),) = shas.items()
    try:
        git("cat-file", "-e", f"{base}^{{commit}}")
        git("merge-base", "--is-ancestor", base, "HEAD")
    except subprocess.CalledProcessError:
        return report([f"{base} is not a commit in HEAD's history (a full clone is needed)"])

    if release:
        for action in sorted(set(actions)):
            try:
                text = git("show", f"{base}:{action}/action.yml")
            except subprocess.CalledProcessError:
                findings.append(f"{action}/action.yml does not exist at {base}")
                continue
            for number, inner, ref in references(text):
                findings.append(
                    f"{action}/action.yml:{number} at {base} calls {inner}@{ref}: "
                    "an action called by reference must call no sibling of its own"
                )
        for path in git("diff", "--name-only", base, "HEAD").splitlines():
            if RELEASE_MAY_CHANGE.match(path):
                continue
            try:
                before = git("show", f"{base}:{path}")
                after = git("show", f"HEAD:{path}")
            except subprocess.CalledProcessError:
                findings.append(f"{path} was added or removed since {base}")
                continue
            if normalized(before) != normalized(after):
                findings.append(f"{path} differs from {base} beyond its internal references")
        if findings:
            return report(
                findings,
                "Prepare the release pull request from main as it is: "
                "python3 scripts/check-internal-action-refs.py --set $(git rev-parse HEAD)",
            )

    print(
        f"All {len(actions)} internal action reference(s) name {base}"
        + (", which carries this release's actions." if release else ".")
    )
    return 0


def report(findings, hint="See SECURITY.md, F-6 and section 6."):
    print("Internal action references:\n")
    for finding in findings:
        print(f"  {finding}")
    print(f"\n{len(findings)} finding(s). {hint}")
    return 1


def main(argv):
    if argv[:1] == ["--set"] and len(argv) == 2:
        return set_refs(argv[1])
    if argv in ([], ["--release"]):
        return check(release=bool(argv))
    sys.exit(__doc__)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
