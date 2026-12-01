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
        encoding filter changes what is scanned, and nothing of them is
        written to the host's disk. /meta/side0 is `git diff --cached --raw`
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
NO_OBJECT = "0" * 40
GITLINK = "160000"
TRUFFLEHOG = ["trufflehog", "filesystem", ".", "--json", "--no-update", "--no-verification",
              "--results=verified,unverified,unknown"]


class Failed(Exception):
    pass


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
    """{sha: bytes} from `git cat-file --batch` output."""
    objects = {}
    while True:
        header = stream.readline()
        if not header:
            return objects
        parts = header.decode("ascii", "replace").split()
        if len(parts) == 2 and parts[1] == "missing":
            continue
        if len(parts) != 3:
            raise Failed(f"unexpected object header from git: {header[:80]!r}")
        sha, kind, size = parts[0], parts[1], int(parts[2])
        data = stream.read(size)
        stream.read(1)
        if len(data) != size:
            raise Failed("the objects from git were cut short")
        if kind == "blob":
            objects[sha] = data


def write_tree(root, files, objects):
    for name, sha in files:
        parts = name.split("/")
        if name.startswith("/") or ".." in parts or "" in parts:
            raise Failed(f"refusing an unexpected path from git: {name!r}")
        if sha not in objects:
            raise Failed(f"git did not send object {sha} ({name!r})")
        dest = os.path.join(root, name)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(objects[sha])


def start(directory, exclude="/meta/exclude"):
    return subprocess.Popen(TRUFFLEHOG + [f"--exclude-paths={exclude}"], cwd=directory,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            stdin=subprocess.DEVNULL)


def results(proc):
    out, err = proc.communicate()
    if proc.returncode != 0:
        # TruffleHog's log has no secrets in it, but only what went wrong
        # is wanted from it.
        lines = [l for l in err.decode(errors="replace").splitlines(True)
                 if '"level":"info' not in l and "info-0" not in l]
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
    # here: it starts slowly (UPX), and two runs side by side took twice as
    # long. The project's patterns anchored at the root are anchored at
    # each directory instead.
    work = "/tmp/scanx"
    staged = [(n, s) for n, s, m, _, _, _ in sides[0] if m != GITLINK and s != NO_OBJECT]
    write_tree(f"{work}/n", staged, objects)
    changed = []
    for j, side in enumerate(sides):
        base = [(o, s) for _, _, _, o, s, m in side if m not in (GITLINK, "000000") and s != NO_OBJECT]
        write_tree(f"{work}/b{j}", base, objects)
        changed.append({norm(n) for n, *_ in side})
    with open("/meta/exclude") as f, open("/tmp/exclude", "w") as g:
        for pattern in f.read().splitlines():
            g.write(("^[^/]+/" + pattern[1:]) if pattern.startswith("^") else pattern)
            g.write("\n")
    known, new = set(), []
    for r in results(start(work, "/tmp/exclude")):
        top, _, rest = location(r)[0].partition("/")
        if top == "n":
            # Reported as the repository's path, not this directory's.
            r["SourceMetadata"]["Data"] = {"Filesystem": {"file": rest, "line": location(r)[1]}}
            new.append((r, rest))
        else:
            known.add(value_key(r))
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
        found = scan_staged() if mode == "staged" else results(start("/scan"))
    except Failed as e:
        print(f"❌ {e}; nothing was reported", file=sys.stderr)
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
