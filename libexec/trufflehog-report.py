"""TruffleHog for scanx, inside the scanner image: runs it and reports what it
found without the secret values.

Started by libexec/scanx-trufflehog.sh in a container with no network.
TruffleHog's JSON carries every secret it found in full (Raw, RawV2,
Redacted, SecretParts). It is read here, in memory, and only the report
leaves the container: which detector, file and line, never the value. A
developer pastes a hook's output into a chat to ask what it means; it must
not hand the secret on.

tree    TruffleHog on /scan, the working tree mounted read-only.

staged  What the next commit adds. The objects come on stdin as
        `git cat-file --batch` writes them: raw blobs, so no smudge, eol or
        encoding filter changes what is scanned. They are written under
        /tmp, an anonymous volume on Docker's disk that goes with the
        container. /meta/side0 is `git diff --cached --raw`
        against HEAD, /meta/side1... the same against each MERGE_HEAD. The
        index's version of each listed file is scanned, and so is each
        parent's version of it. A finding counts only when its value is new
        against every parent: a secret already committed is the
        repository's (scanx scan trufflehog, CI), not this commit's. Matching
        by value rather than by line keeps a rotated AWS secret, whose key
        ID line is unchanged, a finding.

Usage: trufflehog-report.py MODE REPORT COUNT
  REPORT  where to write the report
  COUNT   where to write the number of findings, once the scan has run

Exit status: 0 nothing found, 1 findings, 2 the scan failed (no report).
"""

import hashlib
import json
import os
import re
import subprocess
import sys

ESCAPES = {"a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92}
GITLINK = "160000"
ABSENT = "000000"  # the mode of the side a file does not exist on
TRUFFLEHOG = ["trufflehog", "filesystem", ".", "--json", "--no-update", "--no-verification",
              "--results=verified,unverified,unknown"]


OBJECTS = "/tmp/objects"


class Failed(Exception):
    pass


class BadIgnore(Exception):
    """.trufflehogignore has a pattern that is not a regular expression."""


def unquote(path):
    """A path as git prints it: C-quoted when it has to be (core.quotePath)."""
    if not path.startswith('"'):
        return os.fsdecode(path.encode())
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
    return os.fsdecode(bytes(out))


def read_side(path):
    """[(new path, new sha, new mode, old path, old sha, old mode)] from --raw."""
    entries = []
    with open(path, encoding="ascii", errors="strict") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line.startswith(":"):
                continue
            meta, _, names = line.partition("\t")
            old_mode, new_mode, old_sha, new_sha, status = meta[1:].split(" ")[:5]
            names = [unquote(n) for n in names.split("\t")]
            old_name, new_name = (names[0], names[1]) if len(names) > 1 else (names[0], names[0])
            entries.append((new_name, new_sha, new_mode, old_name, old_sha, old_mode))
    return entries


def read_objects(stream):
    """The blobs from `git cat-file --batch` output, each written to
    OBJECTS/<sha> as it is read rather than held in memory. Returns the
    names of those written."""
    os.makedirs(OBJECTS, exist_ok=True)
    objects = set()
    while True:
        header = stream.readline()
        if not header:
            return objects
        parts = header.decode("ascii", "replace").split()
        if len(parts) == 2 and parts[1] == "missing":
            continue
        if len(parts) != 3 or not re.fullmatch(r"[0-9a-f]{40,64}", parts[0]):
            raise Failed(f"unexpected object header from git: {header[:80]!r}")
        sha, kind, left = parts[0], parts[1], int(parts[2])
        with open(os.path.join(OBJECTS, sha), "wb") as f:
            while left:
                chunk = stream.read(min(left, 1 << 20))
                if not chunk:
                    raise Failed("the objects from git were cut short")
                f.write(chunk)
                left -= len(chunk)
        stream.read(1)
        if kind == "blob":
            objects.add(sha)


def write_tree(root, files, objects, required=True):
    for name, sha in files:
        parts = name.split("/")
        if name.startswith("/") or ".." in parts or "" in parts:
            raise Failed(f"refusing an unexpected path from git: {name!r}")
        if sha not in objects:
            if not required:
                # A parent's version this clone does not have (a partial
                # clone): fewer values known to be old, so more findings.
                continue
            raise Failed(f"git did not send object {sha} ({name!r})")
        dest = os.path.join(root, name)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        # One object can be several files; a link costs no second copy.
        os.link(os.path.join(OBJECTS, sha), dest)


def start(directory, exclude="/meta/exclude"):
    return subprocess.Popen(TRUFFLEHOG + [f"--exclude-paths={exclude}"], cwd=directory,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            stdin=subprocess.DEVNULL)


def results(proc):
    out, err = proc.communicate()
    if proc.returncode != 0:
        # TruffleHog's log has no secrets in it, but only what went wrong
        # is wanted from it.
        log = err.decode(errors="replace")
        if "could not create exclude rules" in log:
            # A pattern Python takes and TruffleHog's RE2 does not
            # (lookaround, backreferences). Its log names the pattern, as
            # the hook wrapped it.
            m = re.search(r"can not compile regular expression:?\s*(.*?)(?:\"|$)", log, re.M)
            which = m.group(1) if m else ""
            # The log may escape the wrapper's backslash once or twice.
            start_at = which.find("x00(?:")
            if start_at >= 0 and which.endswith(")"):
                which = which[start_at + len("x00(?:"):-1]
            raise BadIgnore(f"RE2 cannot compile {safe(which)!r}" if which else "RE2 cannot compile one of them")
        lines = [l for l in log.splitlines(True) if '"level":"info' not in l and "info-0" not in l]
        sys.stderr.writelines(lines[-20:])
        raise Failed(f"TruffleHog failed (exit {proc.returncode})")
    found = []
    for line in out.splitlines():
        # A file name that is not UTF-8 reaches the JSON as raw bytes.
        line = line.decode("utf-8", "replace").strip()
        if not line.startswith("{"):
            continue
        try:
            r = json.loads(line)
        except ValueError:
            # Skipping it would be a finding dropped without a word.
            raise Failed("TruffleHog wrote a result that could not be read")
        if isinstance(r, dict) and "SourceMetadata" in r:
            found.append(r)
    return found


def value_key(r):
    """Which secret, by value: a hash, so no value is kept even in memory
    longer than needed. Raw and RawV2 together: for AWS, Raw is the key ID
    and RawV2 the pair, so a new secret with an old ID is still new."""
    h = hashlib.sha256()
    for part in (r.get("DetectorName"), r.get("Raw"), r.get("RawV2")):
        h.update(str(part or "").encode("utf-8", "surrogateescape") + b"\0")
    return h.hexdigest()


def location(r):
    data = r["SourceMetadata"].get("Data") or {}
    loc = next(iter(data.values()), {}) or {}
    path = str(loc.get("file", ""))
    return (path[2:] if path.startswith("./") else path), loc.get("line")


def scan_staged():
    sides = []
    i = 0
    while os.path.exists(f"/meta/side{i}"):
        sides.append(read_side(f"/meta/side{i}"))
        i += 1
    objects = read_objects(sys.stdin.buffer)
    # One TruffleHog run for the commit and its parents, each a directory
    # here: each start costs seconds, and two runs side by side took twice
    # as long. .trufflehogignore is applied here, to the repository's paths,
    # and only to the staged files: rewriting the patterns to match below
    # each directory changed what some of them meant ((^|/)x, ^a|^b), and
    # a parent's ignored file still holds values that are not new.
    work = "/tmp/scanx"
    patterns = [re.compile(p) for p in ignore_patterns()]

    def excluded(name):
        # As TruffleHog does: a pattern matching a directory (^docs$)
        # leaves out everything below it.
        parts = name.split("/")
        return any(p.search("/".join(parts[:i])) for i in range(1, len(parts) + 1) for p in patterns)

    # TruffleHog still gets every pattern, made unable to match any path,
    # so that one its RE2 cannot compile fails here as it would in CI and
    # in a working tree scan.
    with open("/tmp/exclude", "w") as g:
        for pattern in patterns:
            g.write(f"^\\x00(?:{pattern.pattern})\n")
    staged = [(n, s) for n, s, m, _, _, _ in sides[0] if m not in (GITLINK, ABSENT) and not excluded(n)]
    if not staged:
        # Only submodule pointers moved, deletions, or ignored files:
        # nothing to read. The patterns are still checked, on nothing.
        if patterns:
            os.makedirs(f"{work}/empty", exist_ok=True)
            results(start(f"{work}/empty", "/tmp/exclude"))
        return []
    write_tree(f"{work}/n", staged, objects)
    changed = []
    for j, side in enumerate(sides):
        base = [(o, s) for _, _, _, o, s, m in side if m not in (GITLINK, ABSENT)]
        write_tree(f"{work}/b{j}", base, objects, required=False)
        changed.append({norm(n) for n, *_ in side})
    known, new = set(), []
    for r in results(start(work, "/tmp/exclude")):
        top, _, rest = location(r)[0].partition("/")
        if top == "n":
            # Reported as the repository's path, not this directory's.
            r["SourceMetadata"]["Data"] = {"Filesystem": {"file": rest, "line": location(r)[1]}}
            new.append((r, rest))
        elif re.fullmatch(r"b[0-9]+", top):
            known.add(value_key(r))
        else:
            # Taken as a parent's, it would let the finding through.
            raise Failed(f"TruffleHog reported a path outside the scanned trees: {safe(top)!r}")
    kept = []
    for r, path in new:
        path = norm(path)
        # A file no different from one parent's is that parent's (a merge
        # bringing in what the other branch committed). Only for a path
        # recognised as one of the staged ones: TruffleHog spells bytes
        # that are not UTF-8 its own way, and a name not matched must not
        # drop a finding.
        if path in changed[0] and any(path not in names for names in changed[1:]):
            continue
        if value_key(r) not in known:
            kept.append(r)
    return kept


def ignore_patterns():
    """The project's patterns, each checked: an invalid one makes TruffleHog
    fail, and a hook that cannot scan lets commits through. Python's re and
    TruffleHog's RE2 differ at the edges: a pattern only RE2 takes (\\pL,
    \\Q...\\E) is refused here, one only Python takes (lookaround) by
    TruffleHog; either blocks, with this message, until it is rewritten."""
    with open("/meta/exclude") as f:
        patterns = f.read().splitlines()
    for pattern in patterns:
        try:
            re.compile(pattern)
        except re.error as e:
            raise BadIgnore(f"{pattern!r}: {e}")
    return patterns


def norm(name):
    """A path as TruffleHog's JSON gives it: bytes that are not UTF-8 come
    back as U+FFFD there, so both sides are compared that way."""
    return os.fsencode(name).decode("utf-8", "replace")


def safe(value):
    """For the terminal: a file name cannot move the cursor or start a line."""
    return re.sub(r"[\x00-\x1f\x7f]", "?", str(value))


def main(argv):
    mode, report_path, count_path = argv[1:4]
    try:
        if mode == "staged":
            found = scan_staged()
        else:
            ignore_patterns()
            found = results(start("/scan"))
    except BadIgnore as e:
        print(f"❌ .trufflehogignore has a pattern that cannot be used: {e}", file=sys.stderr)
        print("   Patterns must be valid both in Python's re and in RE2 (no lookaround,"
              " backreferences, \\p classes).", file=sys.stderr)
        with open(count_path, "w") as f:
            f.write("bad-ignore\n")
        return 2
    except Failed as e:
        print(f"❌ {e}; nothing was reported", file=sys.stderr)
        return 2
    except Exception as e:  # anything else is a failed scan, not findings
        print(f"❌ the TruffleHog report failed: {type(e).__name__}: {e}", file=sys.stderr)
        return 2

    findings = sorted({(*location(r), str(r.get("DetectorName", "?")), r.get("Verified") is True)
                       for r in found}, key=lambda f: (f[0], f[1] or 0, f[2]))
    report = {
        "format_version": "1",
        "tool": "trufflehog",
        "mode": mode,
        "findings_count": len(findings),
        "findings": [{"detector": d, "verified": v, "file": p, "line": n} for p, n, d, v in findings],
    }
    with open(report_path, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    with open(count_path, "w") as f:
        f.write(f"{len(findings)}\n")

    if not findings:
        print("✅ TruffleHog: no secrets found", file=sys.stderr)
        return 0
    where = "in the staged changes" if mode == "staged" else "in the working tree"
    print(f"🔑 TruffleHog: {len(findings)} potential secret(s) {where} (values not shown):", file=sys.stderr)
    for p, n, d, _ in findings:
        print(f"   {safe(d)}  {safe(p)}{f':{n}' if n else ''}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
