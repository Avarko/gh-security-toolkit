#!/usr/bin/env python3
"""Fail if the toolkit could again be used as a composite action.

From v3 the toolkit runs only as reusable workflows (SECURITY.md, "Trust
model"). A composite action runs as steps of the caller's job, with all the
job has: the token's permissions, id-token: write, cloud credentials an
earlier step exported, registry logins on disk. GitHub Actions has no
permissions per step, and a public repository cannot stop anyone from
calling an action.yml it contains. So there is none, and this keeps it so:

1. No action.yml or action.yaml anywhere in the repository. Any directory
   with one is callable as Avarko/gh-security-toolkit/<dir>@<ref>.
2. No workflow refers to Avarko/gh-security-toolkit by owner and name: the
   toolkit's own workflows call each other with $/.github/workflows/..., and
   check out the toolkit's code with job.workflow_repository and
   job.workflow_sha, the commit the caller pinned.
3. The privileged jobs (history, deploy, cleanup) of security-scan.yml and
   test-reports.yml are the same, key for key. They are repeated rather than
   shared through a nested workflow, whose ref resolution GitHub does not
   document, and a fix to one that misses the other is how they would drift.
4. Every job of a reusable workflow names its permissions, and the workflow
   sets `permissions: {}` at the top, so no job inherits the caller's ceiling
   by leaving the key out.
"""
import re
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github" / "workflows"
SHARED_JOBS = ("history", "deploy", "cleanup")
PAIR = ("security-scan.yml", "test-reports.yml")


def tracked_files():
    out = subprocess.run(["git", "-C", str(ROOT), "ls-files", "-z"],
                         check=True, capture_output=True).stdout
    return [p for p in out.decode().split("\0") if p]


def load(name):
    with open(WORKFLOWS / name, encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def main():
    problems = []

    for path in tracked_files():
        if Path(path).name in ("action.yml", "action.yaml"):
            problems.append(f"{path}: a composite action; the toolkit has none (see this script)")

    for path in sorted(WORKFLOWS.glob("*.y*ml")):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if re.match(r"^\s*(-\s*)?uses:\s*['\"]?avarko/gh-security-toolkit/", line, re.IGNORECASE):
                problems.append(f"{path.relative_to(ROOT)}:{number}: refers to the toolkit by name; "
                                "use $/.github/workflows/... or job.workflow_sha")

        doc = load(path.name)
        triggers = doc.get(True, doc.get("on")) or {}
        if isinstance(triggers, dict) and "workflow_call" in triggers:
            if doc.get("permissions") != {}:
                problems.append(f"{path.relative_to(ROOT)}: a reusable workflow must set "
                                "`permissions: {}` at the top")
            for job, body in (doc.get("jobs") or {}).items():
                if "permissions" not in body and "uses" not in body:
                    problems.append(f"{path.relative_to(ROOT)}: job {job} names no permissions")

    first, second = (load(name)["jobs"] for name in PAIR)
    for job in SHARED_JOBS:
        if first.get(job) != second.get(job):
            problems.append(f"job {job} differs between {PAIR[0]} and {PAIR[1]}; "
                            "change both the same way")

    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 1
    print(f"No composite actions, no toolkit refs by name, and {', '.join(SHARED_JOBS)} "
          f"agree across {' and '.join(PAIR)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
