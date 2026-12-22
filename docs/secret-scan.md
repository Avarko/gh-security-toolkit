# Secret scan: `secret-scan.yml`

Scans a pull request's or push's commits, or the files, for leaked credentials
with [TruffleHog](https://github.com/trufflesecurity/trufflehog), run from the
toolkit's scanner image (the one `image.ref` pins by digest, so the TruffleHog
version is the one the release was tested with).

It is a reusable workflow with one job, `contents: read`, on a runner of its
own: TruffleHog and the toolkit's script see the checkout and nothing of the
caller's other jobs -- no other token permission, no cloud credentials, no
registry logins. The script (`lib/trufflehog/trufflehog.sh`) is checked out
at `job.workflow_sha`, the commit the caller pinned.

- **Secret values never reach the log.** The job writes `trufflehog.json`
  with detector, file, line and commit only, and prints the same in the job
  summary. The raw TruffleHog output, which carries every secret in full, is
  deleted before the step ends.
- **Unverified findings are reported by default.** A hardcoded database
  password has nothing to verify against, so `--results=verified,unknown`
  would silently drop exactly that kind of leak.
- **No verification by default.** Verifying sends each candidate secret to
  its provider's API. Opt in with `verify: true` if that is acceptable; the
  container then gets network access, otherwise it runs with none.
- **A git scan checks out the full history** (`fetch-depth: 0`), so a scan
  without `base` really is the history, not one commit.

## Pull request and push check (recommended)

Scans only the commits the pull request or push adds:

```yaml
name: Secret scan
on:
  pull_request:
  push:
    branches: [main]

permissions: {}

jobs:
  secret-scan:
    uses: Avarko/gh-security-toolkit/.github/workflows/secret-scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
    with:
      base: ${{ github.event.pull_request.base.sha || github.event.before }}
      head: ${{ github.event.pull_request.head.sha || github.sha }}
```

A push that creates a branch (`before` is all zeros) scans the full history
instead.

## Full history audit

```yaml
  secret-audit:
    uses: Avarko/gh-security-toolkit/.github/workflows/secret-scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
    with:
      fail-on-findings: false   # report, don't block, while triaging the backlog
```

A secret found in history stays in every clone and fork even after the file
is fixed: **rotate it**. Rewriting history does not undo the exposure.

## With scan.yml

`scan.yml` with `secret-scan: true` runs TruffleHog over the scanned files
(not the history) in its scan job, and its findings join `findings.json`:
every TruffleHog finding counts as CRITICAL, so `fail-on` and the Slack
message cover them.

## Inputs

| Input | Default | Description |
|---|---|---|
| `base` | | Scan commits after this one (SHA or ref); empty = full history |
| `head` | the run's commit | Scan up to this commit (it is what is checked out) |
| `scan-type` | `git` | `git` (history), `filesystem` (the files as they are), or `auto` |
| `results` | `verified,unverified,unknown` | Which results to report |
| `verify` | `false` | Verify candidates against provider APIs (sends them off the runner) |
| `exclude-paths-file` | `.trufflehogignore` | Regexes, one per line, against repository-relative paths; a path in the repository |
| `fail-on-findings` | `true` | Fail the job when anything is reported |

## Outputs

| Output | Description |
|---|---|
| `findings-count` | Number of findings |
| `has-verified` | `true` if any finding was verified live |

## From v2 (`actions/scanner/trufflehog`)

The inputs are the same with hyphens (`scan_type` is `scan-type`,
`fail_on_findings` is `fail-on-findings`, `exclude_paths_file` is
`exclude-paths-file`). `path` and `output_dir` are gone: the workflow checks
out the repository itself, and the report stays in the job. The checkout and
`fetch-depth: 0` are the workflow's, not yours.

## False positives

Two ways, both reviewed in pull requests like any other change:

```text
# .trufflehogignore -- regexes against repository-relative paths
# Local development database only; not used in any deployed environment.
^postgres/Dockerfile$
```

```yaml
url: jdbc:postgresql://bus-postgres:5432/postgres  # trufflehog:ignore
```

Prefer the inline comment: it ignores one line, while a path ignores
everything that file will ever contain. `.git/` is always excluded from
filesystem scans (it is the history, which the git mode scans).

## Pre-commit hook

A hook catches a secret before it is in a commit at all, which is the only
point where no rotation is needed. It is a convenience, not the control:
hooks are installed per clone and skipped with `--no-verify`, so the pull
request check above is what enforces it.

With [pre-commit](https://pre-commit.com/), using TruffleHog's own hook
definition:

```yaml
# .pre-commit-config.yaml
repos:
  - repo: https://github.com/trufflesecurity/trufflehog
    rev: v3.99.9   # keep equal to the scanner image's TruffleHog (the image image.ref names)
    hooks:
      - id: trufflehog
        # The upstream hook reports only verified secrets, which misses
        # passwords and other credentials that cannot be verified, and
        # verification sends staged secrets to provider APIs. This scans the
        # staged changes for everything, offline.
        entry: trufflehog git file://. --since-commit HEAD --results=verified,unverified,unknown --no-verification --no-update --fail --trust-local-git-config
```

```bash
pip install pre-commit   # or: brew install pre-commit
pre-commit install
```

`--since-commit HEAD` scans what is staged, not only committed history; it
honours `# trufflehog:ignore` comments. `language: golang` (from the upstream
definition) builds TruffleHog on first use, which needs Go; with TruffleHog
already installed, `language: system` in a `repo: local` hook avoids that.
