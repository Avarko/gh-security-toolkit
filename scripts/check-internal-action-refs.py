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
import re
import subprocess
import sys

import yaml

OWNER_REPO = "avarko/gh-security-toolkit"
INTERNAL = re.compile(r"^avarko/gh-security-toolkit(?=[/@])", re.IGNORECASE)
# Owner and repository match case-insensitively, as GitHub resolves them, and
# the value may be quoted. Every `uses:` the YAML holds is compared with what
# this finds, so a spelling it misses is a finding rather than a pass.
USES = re.compile(
    r"""^(\s*(?:-\s*)?uses:\s*)(["']?)(avarko/gh-security-toolkit(?:/(\S+?))?)@([^\s"']+)\2(.*)$""",
    re.IGNORECASE,
)
SHA = re.compile(r"^[0-9a-f]{40}$")
# The release comparison, on bytes: in a canonical reference line, as --set
# writes it, only the 40 hex digits may differ. Nothing else is normalized --
# not case, not line endings, not what follows the SHA -- so whatever bash or
# YAML would read differently is a difference.
CANONICAL_SHA = re.compile(
    rb"^([ \t]*(?:-[ \t]*)?uses:[ \t]*Avarko/gh-security-toolkit(?:/[A-Za-z0-9._/-]+)?@)[0-9a-f]{40}(?=[ \t\r]|$)",
    re.MULTILINE,
)
COMMENT = "  # release base, see SECURITY.md section 6"
IMAGE_REF = "actions/scan/image.ref"

# Paths whose difference between the base and the release cannot change what
# a nested action runs: documentation, and the image pin the release pull
# request sets, as long as no action called by reference reads it (checked).
RELEASE_MAY_CHANGE = re.compile(r"actions/scan/image\.ref|.*\.md", re.DOTALL)


def git(*args, text=True):
    # surrogateescape: a file name that is not UTF-8 passes through to the
    # next git call intact instead of stopping the check.
    out = subprocess.run(["git", *args], check=True, capture_output=True).stdout
    return out.decode("utf-8", "surrogateescape") if text else out


def is_action_file(path):
    # Any action.yml at any depth, the root's included, and the workflows:
    # everything a caller can name in `uses:`.
    return bool(re.fullmatch(r"(?:.*/)?action\.ya?ml|\.github/workflows/[^/]+\.ya?ml", path, re.DOTALL))


def label(action):
    return action or "(the root action)"


class Unreadable(Exception):
    pass


def read(path):
    try:
        with open(path, encoding="utf-8", newline="") as handle:
            return handle.read()
    except UnicodeDecodeError:
        raise Unreadable(f"{path} is not UTF-8")
    except FileNotFoundError:
        raise Unreadable(f"{path} is tracked but missing from the working tree")


def files():
    # Tracked files, hidden ones included, by the same rule the release
    # comparison uses to decide which files may carry references.
    return sorted(f for f in git("ls-files", "-z").split("\0") if f and is_action_file(f))


def references(text):
    # split("\n"), not splitlines(): YAML and bash take U+2028 and the other
    # characters splitlines() breaks on as part of the line.
    for number, line in enumerate(text.split("\n"), 1):
        match = USES.match(line)
        if match:
            yield number, match.group(4) or "", match.group(5)


def yaml_uses(node, seen=None):
    # Aliases can make the tree cyclic; each node is walked once.
    seen = set() if seen is None else seen
    if id(node) in seen:
        return
    seen.add(id(node))
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "uses" and isinstance(value, str):
                yield value
            else:
                yield from yaml_uses(value, seen)
    elif isinstance(node, list):
        for item in node:
            yield from yaml_uses(item, seen)


def mismatched(text):
    """Where the line match and the YAML disagree about internal references.

    Both ways: a `uses:` the YAML holds that no line matches cannot be
    checked or rewritten, and a line that matches without being a `uses:`
    (text in a run: or description: block) would be rewritten by --set and
    exempted by the release comparison.
    """
    found = [(f"/{a}" if a else "") + f"@{r}" for _, a, r in references(text)]
    try:
        tree = yaml.safe_load(text)
        uses = list(yaml_uses(tree))
    except yaml.YAMLError as error:
        return [f"does not parse as YAML: {str(error).splitlines()[0]}"]
    except RecursionError:
        return ["is nested too deeply to check"]
    parsed = [u[len(OWNER_REPO):] for u in uses if INTERNAL.match(u)]
    out = []
    for ref in parsed:
        if ref in found:
            found.remove(ref)
        else:
            out.append(f"uses {ref} is written in a form this check cannot rewrite; "
                       "write it unquoted, as Avarko/gh-security-toolkit[/<path>]@<sha>")
    out += [f"'{ref}' looks like an internal uses: line but is not one; reword it"
            for ref in found]
    return out


def normalized(data):
    return CANONICAL_SHA.sub(rb"\1REF", data)


def called_file(base, action):
    """The file a reference runs at base: a reusable workflow or action.y(a)ml."""
    prefix = f"{action}/" if action else ""
    candidates = [action] if action.endswith((".yml", ".yaml")) else [
        f"{prefix}action.yml", f"{prefix}action.yaml"]
    for path in candidates:
        try:
            data = git("show", f"{base}:{path}", text=False)
        except subprocess.CalledProcessError:
            continue
        try:
            return path, data.decode("utf-8")
        except UnicodeDecodeError:
            return path, None
    return None, None


def reads_image_ref(commit, path):
    # The called action's own directory (or workflow file) only. An action
    # that reached image.ref through a script elsewhere, or a path built at
    # run time, would not be seen; none does today.
    grep = subprocess.run(
        ["git", "grep", "-q", "-F", "image.ref", commit, "--", path], capture_output=True
    )
    if grep.returncode > 1:
        sys.exit(f"git grep failed in {path} at {commit}")
    return grep.returncode == 0


def mode(commit, path):
    out = git("ls-tree", commit, "--", path).split()
    return out[0] if out else None


def set_refs(sha):
    if not SHA.match(sha):
        sys.exit(f"--set needs a full 40-character commit SHA, not '{sha}'")
    try:
        git("cat-file", "-e", f"{sha}^{{commit}}")
    except subprocess.CalledProcessError:
        sys.exit(f"{sha} is not a commit in this clone")
    changed = 0
    for path in files():
        try:
            lines = read(path).split("\n")
        except Unreadable as error:
            sys.exit(str(error))
        out = [
            USES.sub(
                lambda m: f"{m.group(1)}Avarko/gh-security-toolkit"
                + (f"/{m.group(4)}" if m.group(4) else "") + f"@{sha}{COMMENT}"
                + ("\r" if m.group(6).endswith("\r") else ""),
                line,
            )
            for line in lines
        ]
        if out != lines:
            with open(path, "w", encoding="utf-8", newline="") as handle:
                handle.write("\n".join(out))
            changed += 1
    print(f"Internal references in {changed} file(s) now name {sha}.")
    return check(release=False)


def check(release):
    findings = []
    shas = {}
    for path in files():
        try:
            text = read(path)
        except Unreadable as error:
            findings.append(str(error))
            continue
        for problem in mismatched(text):
            findings.append(f"{path}: {problem}")
        for number, action, ref in references(text):
            if not SHA.match(ref):
                findings.append(f"{path}:{number}: {label(action)}@{ref} is not a full commit SHA")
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
        # Once main's tip, not merely an ancestor: an intermediate commit of a
        # merged branch was never reviewed as a whole.
        if base not in git("rev-list", "--first-parent", "HEAD").split():
            return report([f"{base} was never the tip of HEAD's first-parent history"])
        # Callers run `git archive` output, not stored files. export-subst,
        # filter and ident make the two differ, and the same tree differ
        # between commits.
        for attributes in git("ls-tree", "-r", "-z", "--name-only", "HEAD").split("\0"):
            if attributes.split("/")[-1] != ".gitattributes":
                continue
            if re.search(rb"export-subst|filter|ident", git("show", f"HEAD:{attributes}", text=False)):
                findings.append(f"{attributes} sets export-subst, filter or ident, "
                                "which make what callers run differ from what is compared")
        # --no-renames: a rename would list only the new name, and a script
        # renamed to README.md would then be exempt and its removal unseen.
        changed = [p for p in git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0") if p]
        called = set()
        for action in sorted(set(actions)):
            path, text = called_file(base, action)
            if path is None:
                findings.append(f"{label(action)} has no action.yml or workflow file at {base}")
                continue
            called.add(path)
            if text is None:
                findings.append(f"{path} at {base} is not UTF-8")
                continue
            for number, inner, ref in references(text):
                findings.append(
                    f"{path}:{number} at {base} calls {label(inner)}@{ref}: "
                    "what is called by reference must call no sibling of its own"
                )
            for problem in mismatched(text):
                findings.append(f"{path} at {base}: {problem}")
            # The workflow file, or the action's directory; for the root
            # action, the whole tree.
            where = path if path.startswith(".github/workflows/") else (action or ".")
            if IMAGE_REF in changed and reads_image_ref(base, where):
                findings.append(
                    f"{where} reads {IMAGE_REF} at {base}, which the release changes: "
                    "it would run the base's scanner image. Land the new image.ref on main "
                    "first and prepare the release from there"
                )
        for path in changed:
            if RELEASE_MAY_CHANGE.fullmatch(path):
                continue
            try:
                before = git("show", f"{base}:{path}", text=False)
                after = git("show", f"HEAD:{path}", text=False)
            except subprocess.CalledProcessError:
                findings.append(f"{path} was added or removed since {base}")
                continue
            # Only the action and workflow files hold references the release
            # pull request rewrites; anything else must not change at all.
            # Normalized only in the files that make the calls; what is called
            # holds no references and must match byte for byte.
            if is_action_file(path) and path not in called:
                before, after = normalized(before), normalized(after)
            if before != after:
                findings.append(f"{path} differs from {base} beyond its internal references")
            elif mode(base, path) != mode("HEAD", path):
                findings.append(f"{path} changed mode since {base}")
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
