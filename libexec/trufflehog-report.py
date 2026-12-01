"""Turns TruffleHog's raw output into a report without the secret values.

Runs inside the scanner image, after TruffleHog, in the same container
(libexec/scanx-trufflehog.sh). TruffleHog's JSON carries every secret it
found in full (Raw, RawV2, Redacted, SecretParts). It is written to the
container's /tmp, a tmpfs, and only this report leaves the container: where
and which detector, never the value. A developer pastes a hook's output into
a chat to ask what it means; it must not hand the secret on.

For a staged scan, a finding counts only on a line the commit adds: the files
are scanned whole, so a detector that needs context sees it, but a secret
already in HEAD is the repository's (scanx scan trufflehog, CI), not this
commit's to answer for.

Usage: trufflehog-report.py MODE RC RAW LOG OUT [DIFF NUMSTAT]
  MODE     staged or tree
  RC       TruffleHog's exit status
  RAW      TruffleHog's --json output
  LOG      TruffleHog's stderr
  OUT      report to write
  DIFF     git diff --cached -U0 of the staged changes (staged mode)
  NUMSTAT  git diff --cached --numstat -z of the same (staged mode)

Exit status: 0 nothing found, 1 findings, 2 TruffleHog failed (no report).
"""

import json
import re
import sys

ESCAPES = {"a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92}
HUNK = re.compile(rb"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def unquote(path):
    """A path as git prints it in a diff: C-quoted when it has to be."""
    if not path.startswith('"'):
        return path
    body, out, i = path[1:-1], bytearray(), 0
    while i < len(body):
        c = body[i]
        if c != "\\":
            out += c.encode()
            i += 1
        elif body[i + 1] in "01234567":
            out.append(int(body[i + 1:i + 4], 8))
            i += 4
        else:
            out.append(ESCAPES[body[i + 1]])
            i += 2
    return out.decode("utf-8", "surrogateescape")


def added_lines(diff_path, numstat_path):
    """{path: set of added line numbers}, or None for a path added whole.

    The diff is walked with its hunk counts rather than by looking for
    "+++ " lines: an added line that itself starts with "++ " reads exactly
    like a file header.
    """
    added = {}
    with open(diff_path, "rb") as f:
        lines = f.read().split(b"\n")
    path, removed_left, added_left, i = None, 0, 0, 0
    for line in lines:
        if removed_left or added_left:
            if line.startswith(b"-"):
                removed_left -= 1
            elif line.startswith(b"+"):
                added[path].add(i)
                i += 1
                added_left -= 1
            # "\ No newline at end of file" counts as neither.
            continue
        if line.startswith(b"+++ "):
            # A name with a space in it is followed by a tab, for patch(1).
            raw = line[4:-1] if line.endswith(b"\t") else line[4:]
            name = unquote(raw.decode("ascii", "replace"))
            path = name[2:] if name.startswith("b/") else name
            added.setdefault(path, set())
            continue
        m = HUNK.match(line)
        if m and path is not None:
            removed_left = int(m.group(1)) if m.group(1) is not None else 1
            i = int(m.group(2))
            added_left = int(m.group(3)) if m.group(3) is not None else 1
    # Binary files have no hunks: every finding in a staged one is the
    # commit's. numstat -z marks them "-\t-\t" and is unambiguous about names.
    with open(numstat_path, "rb") as f:
        fields = f.read().split(b"\0")
    j = 0
    while j < len(fields) and fields[j]:
        plus, _, rest = fields[j].partition(b"\t")
        _, _, name = rest.partition(b"\t")
        if name:
            j += 1
        else:  # a rename: "N\tN\t", then the old name, then the new one
            name, j = fields[j + 2], j + 3
        if plus == b"-":
            added[name.decode("utf-8", "surrogateescape")] = None
    return added


def safe(value):
    """For the terminal: a file name cannot move the cursor or start a line."""
    return re.sub(r"[\x00-\x1f\x7f]", "?", str(value))


def main(argv):
    mode, rc, raw, log, out = argv[1:6]
    if rc != "0":
        # TruffleHog's log has no secrets in it, but only what went wrong is
        # wanted from it.
        with open(log, errors="replace") as f:
            errors = [l for l in f if '"level":"info' not in l and "info-0" not in l]
        sys.stderr.writelines(errors[-20:])
        print(f"❌ TruffleHog failed (exit {rc}); nothing was reported", file=sys.stderr)
        return 2
    added = added_lines(argv[6], argv[7]) if mode == "staged" else None

    findings = set()
    with open(raw, errors="replace") as f:
        for line in f:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if not isinstance(r, dict) or "SourceMetadata" not in r:
                continue
            data = r["SourceMetadata"].get("Data") or {}
            loc = next(iter(data.values()), {}) or {}
            path = str(loc.get("file", ""))
            path = path[2:] if path.startswith("./") else path
            lineno = loc.get("line")
            if added is not None:
                lines = added.get(path, set())
                if lines is not None and lineno not in lines:
                    continue
            findings.add((path, lineno or 0, str(r.get("DetectorName", "?")), r.get("Verified") is True))

    report = {
        "format_version": "1",
        "tool": "trufflehog",
        "mode": mode,
        "findings_count": len(findings),
        "findings": [
            {"detector": d, "verified": v, "file": p, "line": n or None}
            for p, n, d, v in sorted(findings)
        ],
    }
    with open(out, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")

    if not findings:
        print("✅ TruffleHog: no secrets found", file=sys.stderr)
        return 0
    where = "in the staged changes" if mode == "staged" else "in the working tree"
    print(f"🔑 TruffleHog: {len(findings)} potential secret(s) {where} (values not shown):", file=sys.stderr)
    for p, n, d, v in sorted(findings):
        print(f"   {safe(d)}  {safe(p)}{f':{n}' if n else ''}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
