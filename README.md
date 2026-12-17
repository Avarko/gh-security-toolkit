# gh-security-toolkit

**Security scanning and reporting toolkit for GitHub Actions CI/CD and Makefile integration for local "shift left" scans during development.**

Provides reusable GitHub Actions composite actions and Makefile integration for vulnerability scanning, misconfiguration detection, and security reporting with flexible publishing options (GitHub Releases and/or GitHub Pages).

---

## Table of contents

- [Overview](#overview)
- [scanx](#scanx)
- [Quick start](#quick-start)
- [Use cases](#use-cases)
- [Architecture](#architecture)
- [Components](#components)
- [GitHub Pages features](#github-pages-features)
- [Configuration](#configuration)
- [Security considerations](#security-considerations)
- [Advanced topics](#advanced-topics)
- [Local development](#local-development)
- [Examples](#examples)

---

## Overview

`gh-security-toolkit` is a modular security scanning solution that integrates multiple industry-standard tools into unified composite actions. Results are published as GitHub Releases with retention policies or as interactive HTML reports on GitHub Pages.

**Key features:**
- **Multi-scanner support**: currently Trivy (filesystem + Docker images) and Semgrep Community Edition
- **Dual publishing for CI/CD scans**: GitHub Releases (with automatic cleanup) or GitHub Pages (with scan history) with automatic cleanup/retention
- **Channel-based organization**: Separate CI/CD scan histories per environment (nightly, PR, manual, etc.)
- **Composite actions**: Run scans in the same job as your build - no artifact upload/download overhead
- **Local scans during development** with the `scanx` command (see [scanx](#scanx)); the Makefile include is legacy

---

## scanx

`scanx` runs the toolkit's local scans from any directory. Nothing is added to
the repository being scanned: no include, no fetched Makefile, no toolkit copy.
It is a thin wrapper around [`Makefile.scanners`](Makefile.scanners), so the
scans, the shared database cache, the provenance banner and the freshness
checks described below are the same ones.

### Install

Requires Docker, git and GNU make 4+ (macOS: `brew install make`, then
`export SCANX_MAKE=gmake`).

```bash
gh repo clone Avarko/gh-security-toolkit ~/.local/share/scanx
~/.local/share/scanx/install.sh        # links ~/.local/bin/scanx
```

`SCANX_BIN_DIR` changes the link directory. `install.sh` is safe to re-run and
warns when the directory is not on `PATH`; `uninstall.sh` removes the link.

### Commands

```bash
scanx scan                          # trivy fs + trivy config + semgrep
scanx scan trivy fs                 # dependencies and secrets in the working tree
scanx scan trivy config             # IaC misconfigurations
scanx scan trivy img my-app:local   # a local Docker image
scanx scan trivy artifact build/libs/app.jar
scanx scan semgrep                  # SAST; needs network for semgrep.dev rulesets
scanx scan trufflehog               # secrets in the working tree (TruffleHog)
scanx scan trufflehog staged        # secrets in what the next commit would add

scanx hook install | uninstall      # pre-commit hook: block commits that add secrets
scanx db update | status | clean    # shared vulnerability database cache
scanx provenance                    # what a scan here would run
scanx update                        # update scanx now (scans already do it first)
scanx clean                         # drop the cached scanner image
scanx version | help
```

Trailing `NAME=value` arguments are passed to make, e.g.
`scanx scan trivy fs __GHST_TRIVY_TIMEOUT=10m`.

### Environment

| Variable | Effect |
|---|---|
| `SCANX_FORMAT=table\|json` | Trivy output format on stdout (default `table`) |
| `SCANX_OFFLINE=1` | No network: no update checks or image pulls, Semgrep skipped (same as `GHST_OFFLINE=1`) |
| `SCANX_NO_PROGRESS=1` | Never redraw a progress line on stderr (same as `--no-progress`); without it one appears only when stderr is a terminal |
| `SCANX_MAKE` | GNU make binary to use (default `make`) |
| `SCANX_HOOK_STRICT=1` | The pre-commit hook blocks the commit when it cannot scan (Docker not running, no image), instead of warning |
| `SCANX_BIN_DIR` | Link directory for `install.sh` / `uninstall.sh` |

Scan results are the only thing on stdout; progress, provenance and warnings go
to stderr. A scan that fails, or finds what `exit-code` in `trivy.yaml` tells it
to fail on, makes `scanx` exit with status 2; `scanx scan` still runs the
remaining scans first.

`scanx scan` runs its three scans side by side and holds back what each one
prints. Each scan's output is shown when it has finished and every scan
before it has been shown, so it always comes in the same order (trivy fs,
trivy config, Semgrep) and never mixed together. On a terminal a status line
shows which scans are still running; `--no-progress` turns it off. A scan's
stderr is shown before its stdout, so its "Full JSON report" line comes just
above its table. `GHST_SCAN_PARALLEL=0` runs them one after another instead,
with their output as it comes, for a machine where three scanners at once
do not fit in memory.

Each scan also leaves its full JSON report in `.scanx/` in the scanned
directory (`trivy-fs.json`, `trivy-config.json`, `trivy-artifact.json`,
`trivy-image.json`, `semgrep.json`), overwritten by the next scan of the same
kind. Trivy runs once: the table on stdout is rendered from that file, so the
two always agree. Where `.scanx/` cannot be written, the reports go to a
temporary directory instead and stderr says which.

- The Trivy reports include passed misconfiguration checks (`"Status":
  "PASS"`), which the table needs for its "Tests: N (SUCCESSES: …)" line.
  Count failures with `select(.Status == "FAIL")`, not the array length.
- The directory carries its own `.gitignore`, so it never shows up in
  `git status`. Docker does not read `.gitignore`: if your Dockerfile copies
  the build context wholesale (`COPY . .`), add `.scanx` to `.dockerignore`,
  or the reports end up in the image.

```bash
scanx scan trivy img my-app:local
jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="CRITICAL")] | length' .scanx/trivy-image.json
```

### Project configuration

Read from the repository root:

- `trivy.yaml` (preferred) or `.trivy.yaml`: `scanx` passes whichever exists
  to Trivy as `--config`. Trivy itself would only find `trivy.yaml`.
- `.semgrep.yaml` or `.semgrep.yml`: when present, `scanx` runs Semgrep with
  it instead of the registry rulesets. Semgrep does not pick it up by itself.
- `.trufflehogignore`: regexes, one per line, against the path from the
  repository root; files TruffleHog skips. The same file
  `actions/scanner/trufflehog` reads in CI from v2.2.0 on.
  A pattern must be valid both in RE2 and in Python's `re` (no lookaround,
  backreferences or `\p` classes); one that is not blocks the hook until it
  is fixed. The hook matches with Python, CI with RE2: keep to the common
  ground (`\w` and `\d` are Unicode in one and ASCII in the other,
  `[[:alpha:]]` and `a{,3}` mean different things).
- `.trivyignore` and `.semgrepignore`: read by Trivy and Semgrep directly.
  `.trivyignore.yaml` is read only when `trivy.yaml` names it with
  `ignorefile: .trivyignore.yaml` (see [Ignoring findings](#ignoring-findings-trivyignore)).

See [Ignore CVEs](#ignore-cves).

### Secrets: pre-commit hook

A secret that reaches a pushed commit stays in the history, and the only fix
is rotating it. The hook stops it before the commit is made:

```bash
cd my-repo
scanx hook install      # writes .git/hooks/pre-commit
```

Each `git commit` then runs TruffleHog from the scanner image on what is
staged, and refuses the commit when it adds something that looks like a
secret:

```text
🔑 TruffleHog: 2 potential secret(s) in the staged changes (values not shown):
   AWS  config/app.properties:4
   SlackWebhook  scripts/notify.py:12

⛔ Commit blocked: 2 potential secret(s) in the staged changes (listed above).
```

- **What is scanned:** the staged version of each added, copied, modified,
  renamed or retyped file, as git stores it (no smudge or line-ending
  filters), which is what the commit will contain, whatever the working tree
  has. The previous version of each is scanned too, and a finding counts only
  when its value is not already there: a secret already in a file the commit
  changes, renames or deletes is for `scanx scan trufflehog` and CI, but a
  rotated one is new even when its line, such as an AWS key ID, is not. A
  value copied from a file the commit does not touch counts as new. In a
  merge, what either branch already had does not count.
- **Nothing leaves the machine:** the files go to the container on stdin
  (it writes them to a Docker volume removed with it), the container has no
  network, and TruffleHog runs with
  `--no-verification`, which would otherwise send each candidate to the
  service it belongs to. Its raw output, which holds the values, stays in the
  container; the output and `.scanx/trufflehog-staged.json` name the
  detector, file and line only.
- **Not a secret:** add `# trufflehog:ignore` to the line (any comment syntax),
  or the path to `.trufflehogignore` with a reason (the staged version of it
  is read). `git commit --no-verify` skips the hook once.
- **When it cannot scan** (Docker not running, no image and no network), it
  warns and lets the commit through. Only a CI that runs
  `actions/scanner/trufflehog` scans the change again; `actions/security-scan`
  does not run TruffleHog. `SCANX_HOOK_STRICT=1` makes the hook block instead.
- **Speed:** about 2 seconds per commit on a GitHub runner, 4-6 on a laptop
  with Docker in a VM, mostly TruffleHog starting up. The
  hook does not update scanx first; the image is checked once a day, and not
  at all with `SCANX_OFFLINE=1`. A commit with nothing to scan (a reword, a
  deletion) passes without starting a container.
- **macOS Git GUIs** start hooks without your shell's environment: the hook
  adds Homebrew's paths and uses `gmake` when `make` is Apple's 3.81.
- **Hook managers:** `scanx hook install` leaves an existing `pre-commit` hook
  alone and does nothing when `core.hooksPath` is set (husky, lefthook). Call
  `scanx hook pre-commit` from those instead; it exits non-zero to block. For
  the [pre-commit](https://pre-commit.com) framework:

  ```yaml
  - repo: local
    hooks:
      - id: scanx-trufflehog
        name: secrets (scanx, TruffleHog)
        entry: scanx hook pre-commit
        language: system
        pass_filenames: false
  ```

The hook is a per-clone opt-in: `.git/hooks` is not committed, so each
developer installs it once per repository. Developers without scanx are not
affected.

### Staying current

Every `scanx scan`, `scanx db` and `scanx provenance` starts with
"Checking for updates...": it fetches its own clone, fast-forwards it to the
upstream of the checked-out branch and restarts itself if anything changed,
then pulls the scanner image; the two run side by side. A check that succeeded
holds for `SCANX_CHECK_INTERVAL_MINUTES` (10), so scans in quick succession do
not repeat it; `0` checks on every run. A clone with local commits or uncommitted changes
is reported and left as it is. If the network cannot be reached the scan goes
on with what is installed and says so; after 14 days without a confirmed-current
check, scans refuse, as described in [What keeps itself current](#what-keeps-itself-current).
Offline, each scan tries the registry once before going on.
`SCANX_NO_UPDATE=1` skips the check for one command; `SCANX_OFFLINE=1` is the
way out on an air-gapped machine. The databases refresh themselves as before.

What lands on the branch your clone follows runs on your machine at your next
scan, with no step of yours in between, and the commits are not
signature-checked. Keep the clone on `main`; a feature branch you checked out
once keeps updating from that branch.

`scanx` is run directly from the command line. Project Makefiles should not
wrap it: repositories are shared with developers who do not have scanx.

## Quick start

### Manual scans during local development (legacy Makefile include, deprecated)

> **Deprecated.** Prefer [scanx](#scanx). The include below makes every
> repository depend on fetching this file at make time, and a repository whose
> include uses `include $(shell … curl …)` cannot run *any* make target when
> the fetch fails. It keeps working for existing repositories while they move
> to scanx.

1. Add the following include code in your project's Makefile:

```makefile
# Avarko/gh-security-toolkit security scanner Makefile inclusion
__GHST_VERSION ?= main
__GHST_DIR := .gh-security-toolkit
__GHST_MAKEFILE := $(__GHST_DIR)/Makefile.scanners
__GHST_URL := https://raw.githubusercontent.com/Avarko/gh-security-toolkit/$(__GHST_VERSION)/Makefile.scanners

$(__GHST_MAKEFILE):
	@echo "Fetching gh-security-toolkit ($(__GHST_VERSION))..."
	@mkdir -p $(__GHST_DIR)
	@curl -fsSL --max-time 30 "$(__GHST_URL)" -o $(__GHST_MAKEFILE).tmp || { \
		echo "Could not fetch $(__GHST_URL)"; \
		rm -f $(__GHST_MAKEFILE).tmp; \
		exit 1; \
	}
	@mv $(__GHST_MAKEFILE).tmp $(__GHST_MAKEFILE)

-include $(__GHST_MAKEFILE)

.PHONY: sec/update
sec/update: ## Re-fetch the security toolkit makefile
	@rm -f $(__GHST_MAKEFILE)
	@$(MAKE) --no-print-directory $(__GHST_MAKEFILE)
	@echo "✅ Toolkit updated"
```

2. Then simply start scanning:

```bash
make sec/scan/help  # Show all commands
make sec/scan       # Perform full scan
```

3. To scan a Docker image and hand the result to an LLM agent for triage, use the full JSON report every scan leaves in `.scanx/`:

```bash
make -s sec/scan/trivy/img IMAGE=my-app:local   # writes .scanx/trivy-image.json
```

Then ask the agent to work through it, e.g.:

> Go through `.scanx/trivy-image.json` and list every CRITICAL and HIGH CVE. For each one, find the fixed version — check the actual current release of the affected library (its releases page, changelog, or package registry) rather than relying on your own memory of version numbers, since that can be outdated. Then tell me which upgrades are safe to apply now and which have dependency conflicts.

Nothing is bundled: `trivy.yaml` and `.trivyignore` are files you write in your own repository root, and Trivy picks them up on its own when they are there. With them in place, a re-run after upgrading only shows what is genuinely still open.

### What produced a scan

Every Trivy scan begins by saying what it ran:

```
==> gh-security-toolkit: image 'main' published 2026-09-04 (newest as of 3 h ago), digest sha256:38a4dce76a2a, revision 2b8427fa9c17
==> trivy-incremental-dbs: main 2026-09-06, java 2026-09-06, newest as of 3 h ago, helper helper-v1.1.0
🔍 Scanning image my-app:local (offline mode)...
```

One line per source, named by the repository it comes from. The first is the
scanner: which image tag, when it was published, the digest it resolved to and
the commit behind it. The second is the data: which version of each
vulnerability database the scan will match against and which helper assembled
it.

Each carries a date as well as an identifier. The date is what a reader can
judge at a glance — a database from last week explains a finding that appeared
overnight — while the digest and version are what they need when the run has to
be reproduced exactly.

And each says whether it is the newest available, which is the question a date
alone leaves open. Both halves already asked it daily and discarded the answer:
the image pull knows whether it downloaded anything, and the database update
resolves against the published manifest. Freshness is a property of a check
rather than of an artifact, so the report says when the question was last asked
as well as what came back — `registry unreachable, last confirmed 2 days ago`
is the case worth having, because before this an image could be arbitrarily old
with nothing having failed and nothing having said so. The age is measured from
the last check that reached the registry, not the last attempt, since an
unreachable registry is retried every hour.

Both go to stderr, so neither lands in a report redirected to a file.

`sec/scan/semgrep` prints neither, and `sec/scan` therefore reports provenance
for the Trivy half of its work only. It runs a pinned Semgrep image over
rulesets fetched from `semgrep.dev`, so the database line would have nothing
true to say and printing it would mean downloading a database the scan never
reads. What that leaves unsaid is the ruleset version, which the registry does
not offer — a `p/` ruleset is whatever it is on the day, and two scans of the
same commit a month apart can differ for that reason alone.

This matters because a tag is not an answer. `main` moves, and two developers
scanning the same code on the same day can get different findings with nothing
in the output to explain it.

`make sec/provenance` prints the same in full, including the tool versions
inside the image and the database cache in detail, without running a scan.

Two things are worth knowing about the pin:

- Pinning the include to a release tag pins the scan commands, not the scanner.
  Only a `main` image is published, so the image can change under a fixed
  include. When the two differ, every scan says so.
- An image published before provenance labelling reports its tool versions as
  `unknown`. Pull it again once a labelled image exists.

#### The third source: this file

The image and the database keep themselves current. `Makefile.scanners` does
not, and that is easy to miss. The include rule above fetches it once into
`.gh-security-toolkit/` and has no prerequisites, so Make never refetches it: a
repository set up in March is still running March's scan commands today, and
moving the `v1` tag does nothing for it. A moved tag only reaches a machine
that fetches again.

It fixes itself now, without ever rewriting itself behind your back. Once a
day it fetches what is published at the version you pinned and compares the
two files. When they differ it says so, and it marks itself out of date -- which
makes Make re-fetch it through the include rule your own Makefile already has,
before the next scan starts, restarting with the new file in the same command.
The scan that discovers the update still runs on the old file; the one after it
does not.

While it is out of date, every scan says so:

```
    note: these scan commands are not the ones published at 'v1'
          (checked 4 min ago). The next run with a
          network re-fetches this file and restarts with it.
```

Content, not version — pinning to a moving tag means the version string is
identical on both sides while the file behind it has changed.

#### Air-gapped and offline use

`GHST_OFFLINE=1` makes every scan work as well as it can without a network,
which means fewer checks and less metadata rather than guesses. No image pull,
no database update, no comparison of this file against the published one. The
banner reports the checks it did not make as not made:

```
==> gh-security-toolkit: image 'main' published 2026-09-04 (not checked, GHST_OFFLINE=1), digest ...
==> trivy-incremental-dbs: main 2026-09-06, java 2026-09-06, not checked 2 min ago, offline (last confirmed newest 4 days ago), helper helper-v1.1.0
```

Everything that can be answered from what is already on the machine still is —
versions, digests, the commit behind the image, how old the database is. The
one thing that changes is that nothing claims to have looked.

`sec/scan/semgrep` is skipped outright and says so, because there is nothing it
could do: its rulesets come from `semgrep.dev` on every run and it has no
offline mode to fall back on. `sec/scan` therefore does the Trivy half and
reports the Semgrep half as skipped, rather than failing on a traceback halfway
through:

```
⏭️  Skipping Semgrep: its rulesets are fetched from semgrep.dev and GHST_OFFLINE=1.
   The Trivy scans do run air-gapped; this one has nothing to run without a network.
```

### What keeps itself current

Publishing a new version of the toolkit should not require asking anybody to
run anything. Every part of what a scan uses refreshes on its own, and the
parts that cannot reach the network refuse rather than quietly scanning with
old data.

| Artefact | Where it lives | How it refreshes | If it cannot |
| --- | --- | --- | --- |
| `Makefile.scanners` | `.gh-security-toolkit/` in your repository | Compared against the published file once a day during a scan. When a newer one exists, the next scan re-fetches it through your own include rule and Make restarts with it. | Scan refuses once nothing has confirmed it for `__GHST_MAX_STALE_DAYS` (14), unless the host has no `cmp` or no `curl` and so could never have compared them. |
| Scanner image | Docker | `docker pull` when the last confirmed check is more than `__GHST_IMAGE_MAX_AGE_DAYS` (1) old (under scanx, more than `SCANX_CHECK_INTERVAL_MINUTES` (10) minutes old, the same interval as scanx's own check), or the last attempt found the registry unreachable more than `__GHST_IMAGE_UNREACHABLE_RETRY_MINUTES` (60) ago, so an offline machine waits on one registry timeout an hour. The image it replaces is removed if nothing else tags it. | Scan refuses once nothing has confirmed it for `__GHST_MAX_STALE_DAYS` (14). |
| Trivy databases | `~/.cache/gh-security-toolkit/trivy-db` | The helper updates them incrementally, applying deltas rather than re-downloading: when they are a day old, and once after each daily publication (04:00 UTC). A failed check after the publication does not stop a scan, and is retried an hour later. Two scans at once share one update; the second waits for it. | Scan refuses at `__GHST_DB_MAX_AGE_DAYS` (14). |
| Containers | Docker | Nothing to refresh: every run is `--rm`, so none are kept. | — |
| Semgrep | Inside the scanner image | With the image. Its version and every Python package under it are pinned by hash in `cli/semgrep/requirements.txt`, matched by CI's `pip install semgrep==`. | As the scanner image. |
| Semgrep rulesets | `semgrep.dev` | Fetched on every scan, so they are always current — and never reproducible. | Scan fails; Semgrep has no offline mode. |

`GHST_OFFLINE=1` turns all of it off, including the refusals and including the
re-fetch itself — an air-gapped machine is not a broken one. That is the intended way to run without a
network, and the reason the refusals name it.

The one exemption is deliberate. "We asked and got no answer" and "we have no
way to ask" are different, and only the first is worth refusing over: a host
missing `cmp` or `curl` would otherwise be told, a fortnight later, to fix a
network that was never the problem. The scanner image is still enforced there,
since pulling it needs neither.

Every scan is held to both refusals, Semgrep included: it runs from the
scanner image too.

Semgrep is the exception in one respect, and the table says so. It is the
only scanner that needs the network *while it runs*: its rulesets live in a
registry, and under `--network=none` it does not degrade but dies, with a
Python traceback and exit 2. So `GHST_OFFLINE=1` skips it rather than leaving
it to crash, and an air-gapped scan means the Trivy half. A repository with its
own `.semgrep.yaml` is not subject to that, since local rules need no registry.

### Ignore CVEs

Not everything can be fixed immediately. A common case: a CVE is already patched upstream in a library, but the version that fixes it can't be adopted yet — for example, Spring Boot pins a transitive dependency's version and overriding it breaks compatibility elsewhere, so the fix isn't actually installable until Spring Boot itself moves. In situations like this, the finding needs to be ignored for now rather than left blocking every scan.

Add a `.trivyignore` file at the repository root:

```
# .trivyignore

# Fixed in jackson-databind 2.17.2, but spring-boot-starter-parent 3.2.x
# pins jackson to 2.16.x; overriding it individually breaks Boot's own
# dependency management. Revisit once we're on Boot 3.3+.
# Tracked in JIRA-4821.
CVE-2023-35116 exp:2026-12-31

# No fix available yet upstream. Re-check on the next scan.
CVE-2024-1234 exp:2026-10-01
```

See [Ignoring findings (`.trivyignore`)](#ignoring-findings-trivyignore) below for the full syntax, including per-path/per-package ignores via `.trivyignore.yaml`.

### Without GitHub Pages: history, gating and Slack on any plan

`actions/scan` publishes nothing. To alert on regressions without Pages,
`actions/findings` compares each scan with the previous one of the same
channel. That baseline is kept in one of two places.

**Actions artifact** (`baseline: artifact`): runs on the default branch save
their `findings.json` as an artifact named `security-findings-<channel>`; the
next run, on any branch, compares with the newest one. It adds no tags or
releases to the repository and needs `actions: read`, not `contents: write`.
`baseline: artifact` and `save-baseline` arrive in the first release after
v2.2.1: pin that release's commit (see [Which ref to
pin](#scanning-in-ci-actionsscan)). An older release ignores them with only a
warning and keeps comparing with GitHub Releases.

```yaml
permissions:
  contents: read
  actions: read          # find the previous scan's artifact

steps:
  - id: scan
    uses: Avarko/gh-security-toolkit/actions/scan@<release commit>  # v2.x.y

  - id: findings
    uses: Avarko/gh-security-toolkit/actions/findings@<release commit>  # v2.x.y
    with:
      scan-dir: ${{ steps.scan.outputs.output-dir }}
      channel: master
      baseline: artifact
      # Save only from the default branch: a pull request's scan is not a
      # baseline. Artifacts from other branches are never read anyway.
      save-baseline: ${{ github.ref == 'refs/heads/master' && github.event_name != 'pull_request' }}
      fail-on: none      # or CRITICAL/HIGH: fail only on NEW findings

  - if: github.ref == 'refs/heads/master' && github.event_name != 'pull_request'
    uses: Avarko/gh-security-toolkit/actions/notify/slack@<release commit>  # v2.x.y
    with:
      findings: ${{ steps.findings.outputs.findings }}
      slack_webhook_url: ${{ secrets.SLACK_WEBHOOK_URL }}
      notify_on: high_and_critical
```

Only artifacts uploaded by runs of this repository on its default branch
(or `baseline-branch`) are read: a pull request runs its own copy of the
workflow, and one from a fork could otherwise upload a baseline that hides
its findings. Artifacts expire, 90 days by default
(`baseline-retention-days`), so run the workflow on a schedule; when the
newest has expired, the next run has nothing to compare with and becomes the
new baseline. When `fail-on` fails the step, the scan is not saved, so the
regression keeps failing until it is fixed or accepted.

**GitHub Release** (`baseline: release`, the default): publish each scan with
`actions/publisher/github-release`, which also keeps the reports as release
assets. Each release adds a `security-scan-<channel>-*` tag to the repository,
next to its own version tags, and needs `contents: write`:

```yaml
- id: findings
  uses: Avarko/gh-security-toolkit/actions/findings@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
  with:
    scan-dir: ${{ steps.scan.outputs.output-dir }}
    channel: nightly-master      # compared with the newest security-scan-nightly-master-* release

- uses: Avarko/gh-security-toolkit/actions/publisher/github-release@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
  with:
    outdir: ${{ steps.scan.outputs.output-dir }}
    channel: security-scan-nightly-master
    tag_name: security-scan-nightly-master-${{ github.run_id }}-${{ github.run_attempt }}
    release_name: Security scan nightly-master
    body_file: ${{ steps.findings.outputs.summary }}
    prerelease: "true"
    retention_keep: "30"
```

Artifacts and release assets alike can be read by everyone who can read the
repository (artifacts of a public repository by any signed-in user), so this
fits private repositories best.

### Scanning in CI: `actions/scan`

`actions/scan` runs the same scans as `scanx scan`, from the same release of
`Makefile.scanners`, in the scanner image that release names by digest. It
installs nothing on the runner and publishes nothing: it writes each tool's own
JSON report and a `manifest.json`, and what happens to them next is up to the
workflow. A finding it reports can be reproduced with `scanx scan` on the same
commit.

```yaml
name: Nightly production scan
on:
  schedule:
    - cron: "17 2 * * *"

permissions:
  contents: read

jobs:
  scan:
    runs-on: ubuntu-24.04   # Linux, with Docker, make, jq and git
    steps:
      - uses: actions/checkout@v7
        with:
          ref: v1.4.2          # what runs in production

      # Optional: the production image, pulled with your own credentials.
      - run: docker pull registry.example.com/app@sha256:...

      - id: scan
        uses: Avarko/gh-security-toolkit/actions/scan@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
        with:
          image-ref: registry.example.com/app@sha256:...

      # Reports and manifest are in ${{ steps.scan.outputs.output-dir }}.
```

| Input | Default | |
|---|---|---|
| `path` | `.` | Directory to scan; its `trivy.yaml`, `.trivyignore(.yaml)`, `.semgrep.yaml` and `.semgrepignore` apply |
| `image-ref` | | Image to scan as well; must be in the runner's Docker daemon |
| `scanners` | `fs,config,semgrep` (+ `image` with `image-ref`) | Subset to run |
| `output-dir` | `$RUNNER_TEMP/gh-security-toolkit` | Where the files go; must be outside `path` |
| `fail-on-error` | `true` | Fail when a scanner did not complete or the database update failed. Findings never fail the step |

`path` and `output-dir` may contain only letters, digits and `. _ / @ + = , : ~ -`,
and `image-ref` only what an image reference can: the values reach `make`,
which would otherwise expand them.

Output files: `trivy-fs.json`, `trivy-config.json`, `trivy-image.json` and
`semgrep.json` (each only if its scanner ran) are the tools' native JSON.
`manifest.json` says which release and image ran, the tool and database
versions, the target's commit and image, which of the project's configuration
files applied (a `.semgrep.yaml` replaces the default rulesets), and for each
scanner `ok`, `failed` or `skipped` -- the difference between "no findings"
and "did not run". Judge a scanner by its `status`, not by its `file`: a
Semgrep that failed still leaves its report, for the errors in it. Its schema is
[`actions/scan/manifest.schema.json`](actions/scan/manifest.schema.json).

The vulnerability databases (a few GB unpacked) are fetched on every run into
`~/.cache/gh-security-toolkit/trivy-db`. Caching that directory with
`actions/cache` in your own workflow saves most of the download.

**Which ref to pin.** Pin by commit, with the release after it, and let
Dependabot propose each new release:

```yaml
uses: Avarko/gh-security-toolkit/actions/scan@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
```

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

Every release names its commit on its [release page](https://github.com/Avarko/gh-security-toolkit/releases);
the examples in this repository pin v2.2.1, so take the newest.

| Pin | You get |
|---|---|
| The release's commit, `# v2.x.y` after it | Exactly that release, down to every action it calls and the scanner image; Dependabot proposes the next as a pull request. **Recommended** |
| `@v2.x.y` | The same release by name. Release tags are immutable here, but an organization that requires SHA pins refuses a tag |
| `@v2` | Every compatible release on your next run after `v2` is moved to it, with no review on your side |
| `@main` | Every merge, released or not. Do not |

A tag is a pointer that whoever controls this repository's account or tokens
can move, and a moved tag reaches every caller on its next run. A commit
cannot be moved, so a new release reaches you only through a pull request you
merge. `actions/scan` calls no other action. From the first release after
v2.2.1 the toolkit's other actions call one another by commit as well, so
pinning `security-scan` by commit then holds all of the toolkit's code it runs
too; up to v2.2.1 its nested calls follow `v2`, and an organization that
requires SHA pins refuses them. See [SECURITY.md](SECURITY.md#6-releasing).

Within v2 the inputs, outputs, file names and the manifest's existing fields
keep their names, types and meaning. Fields, files, inputs and scanners may be
added, so a reader should ignore what it does not know. A change that would
break a reader -- including a tool changing its own report format, such as
Trivy's `SchemaVersion` -- is released as v3, and `v2` stays where it is.

`v1` is frozen at an August 2026 snapshot and is not updated; move to `v2`.

### GitHub Actions CI/CD

The security scan runs as a composite action in the same job as your build. No artifact uploads needed - just pass the filesystem path and/or Docker image reference directly.

**Step 1: Create client configuration** (optional but recommended):

```yaml
# .gh-security-toolkit/config.yaml
version: "1"

organization:
  display_name: "My Company"
  logo_url: "https://example.com/logo.svg"

repository:
  display_name: "My Application"

scanning:
  trivy:
    severity: "MEDIUM,HIGH,CRITICAL"
  semgrep:
    configs:
      - "p/owasp-top-ten"
      - "p/java"

publishing:
  retention_keep: 20
```

**Step 2: Add workflow**:

```yaml
name: Build and Scan
on: [push]

jobs:
  build-and-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: write       # Required for creating releases and tags
      id-token: write       # Required for OIDC authentication (GitHub Pages)
      pages: write          # Required for deploying to GitHub Pages
      actions: read         # Required for artifact management

    steps:
      - uses: actions/checkout@v7

      - name: Build application
        run: |
          # Your build steps here
          ./build.sh

      - name: Build Docker image
        run: |
          docker build -t myapp:${{ github.sha }} .

      # Run security scan - everything in the same job!
      # Config from .gh-security-toolkit/config.yaml is automatically loaded
      - name: Security scan
        uses: Avarko/gh-security-toolkit/actions/security-scan@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
        with:
          channel: nightly-master
          scan_filesystem_paths: .                       # Scan the checkout directory
          scan_docker_image_ref: myapp:${{ github.sha }} # Scan the built image
          publish_to: github-pages
```

### Publishing test reports

```yaml
      - name: Run tests with coverage
        run: mvn test jacoco:report surefire-report:report

      - name: Publish test reports
        uses: Avarko/gh-security-toolkit/actions/publish-test-reports@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
        with:
          channel: main
          jacoco_report_path: target/site/jacoco
          surefire_report_path: target/site/surefire-report
```

---

## Use cases

### 1. **Shift left development**
> "As a developer, I want to easily run local vulnerability scans to assess the impact of updates to Docker images, Terraform, application libraries, and utility scripts."

Enable and run local scans with just a few additional lines in the Makefile.

### 2. **Manage findings lifecycle**
> "As a developer, I want to configure which vulnerabilities and misconfigurations to report, so the results remain actionable."

The scanners read `trivy.yaml`, `.trivyignore` and `.semgrepignore` from your repository when you provide them; the toolkit ships none of them.

### 3. **Nightly Continuous Scans**
> "As a security engineer, I want nightly scans of all main branches with historical diffs and results to GitHub Releases with alerts to Slack."

Use the provided composite action to:
- build & scan containers,
- upload results as JSON artifacts or GitHub Releases,
- compare with previous scans,
- and send summarized diffs to Slack.

### 4. **Historical Scan Tracking**
> "As a team, I want to track security scan results over time to understand our security posture trends."

The toolkit publishes scan results to GitHub Releases (with configurable retention policies) and generates GitHub Pages with historical scan comparisons across channels.

### 5. **Multi-Channel Notifications**
> "As an (secops) engineering lead/product owner, I want summarized vulnerability reports automatically sent to Slack and GitHub."

Currently provides integration to Slack. Other notifications easy to add.

### 6. **Security Baseline Across Repos**
> "As a platform team, I want a reusable, uniform scanning standard across all projects."

The toolkit provides opinionated, versioned composite actions and local development scripts you can apply with varying levels of enforcement.


---

## Architecture

```
gh-security-toolkit/
├─ actions/
│  ├─ security-scan/            # Main composite action for security scanning
│  │  └─ action.yml             # Runs Trivy, Semgrep, summarizes, publishes
│  │
│  ├─ publish-test-reports/     # Composite action for test reports
│  │  └─ action.yml             # Publishes JaCoCo/Surefire to GitHub Pages
│  │
│  ├─ scanner/                  # Scan execution
│  │  ├─ trivy/                 # Filesystem + Docker image scanning
│  │  └─ semgrep/               # SAST scanning
│  │
│  ├─ summarizer/               # Result aggregation
│  │  └─ action.yml
│  │
│  ├─ publisher/                # Result publishing
│  │  ├─ github-release/        # Publish to GitHub Releases
│  │  └─ github-pages/          # Publish to GitHub Pages
│  │
│  ├─ builder/
│  │  └─ dashboard/             # Builds React dashboard SPA
│  │
│  └─ cleanup/
│     └─ github-release/        # Release retention management
│
├─ cli/                         # Docker-based CLI
│  └─ Dockerfile
│
├─ scripts/                     # JBang processing scripts
│  ├─ github_pages_builder.java
│  ├─ slack_integration.java
│  └─ trivy_summarize.java
│
├─ dashboard/                   # React + Vite SPA for GitHub Pages UI
│  ├─ src/
│  │  ├─ features/scans/        # Scan visualization components
│  │  │  ├─ model/              # Zod schemas for data validation
│  │  │  ├─ charts/             # ECharts configurations
│  │  │  └─ api/                # Data fetching from /data/*
│  │  └─ lib/                   # Utilities (tenant path resolution, etc.)
│  ├─ package.json
│  ├─ vite.config.ts
│  └─ tsconfig.json
│
└─ src/main/java/fi/evolver/secops/githubPages/  # Java model classes
   ├─ GitHubPagesBuilder.java
   ├─ loader/
   ├─ model/
   ├─ renderer/
   ├─ transformer/
   └─ viewmodel/
```

---

## Components

### Main Actions

| Action | Purpose |
|--------|---------|
| **`actions/scan`** | Runs scanx's scans from the pinned scanner image; native JSON reports and a manifest, no publishing |
| **`actions/security-scan`** | Main composite action: runs Trivy + Semgrep, summarizes, publishes |
| **`actions/publish-test-reports`** | Publishes JaCoCo/Surefire test reports to GitHub Pages |
| **`actions/findings`** | Normalises scan reports into `findings.json` + `FINDINGS.md`, diffs against the channel's previous scan (Actions artifact or GitHub Release) by finding identity, optional `fail-on` gate for new findings. No Pages needed |
| **`actions/notify/slack`** | Slack message on new findings (`findings:` input, any plan) or on count changes in Pages scan history |

### Scanners

| Scanner | Type | Scans |
|---------|------|-------|
| **Trivy** | Filesystem + Image | Vulnerabilities, Misconfigurations |
| **Semgrep** | SAST | Code security issues, secrets |
| **TruffleHog** | Git history / filesystem | Leaked credentials; report without secret values ([`actions/scanner/trufflehog`](actions/scanner/trufflehog/README.md)) |

### Publishers

| Publisher | Output | Features |
|-----------|--------|----------|
| **GitHub Release** | Tagged releases | Retention by count/age, JSON attachments |
| **GitHub Pages** | Static HTML | Scan history, interactive tables, CVE links |

### Publishing options

```yaml
publish_to: "github-release"           # Only releases
publish_to: "github-pages"             # Only Pages (requires Private Pages)
publish_to: "github-release,github-pages"  # Both
```

---

## GitHub Pages features

**Channel-based organization**

```
./
├── index.html                              # All channels overview
├── style.css                               # Unified styles
└── data/
    ├── hist/
    │   └── scan-history.json               # Versioned history (v2) for charts
    ├── channels/
    │   └── nightly-master/
    │       └── index.html                  # Channel scan history
    └── runs/
        └── nightly-master/
            ├── 2025-11-09-120000Z/
            │   ├── index.html              # Scan detail report
            │   ├── scan-run.json
            │   ├── trivy-fs-results.json
            │   ├── trivy-image-results.json
            │   └── semgrep-results.json
            └── 2025-11-08-120000Z/
                └── ...
```

**Interactive features:**
- Vulnerability tables with severity highlighting
- Channel timeline graphs with toggleable severities (powered by persistent scan-history JSON v2)
- Direct CVE links to OSV, NVD, CVE.org
- Raw JSON data downloads
- Sticky footer with metadata (CI job, Git info)
- Scan history navigation

**Privacy:**
- Enforces Private Pages (GitHub Enterprise Cloud required)
- Deployment fails if Pages is configured as public

---

## Data structure

GitHub Pages deployment: each repository has its own private Pages site with its own scan data.

```
./                              # GitHub Pages root
├── index.html                  # Dashboard SPA entry point
├── assets/                     # Dashboard static files (JS, CSS)
└── data/
    ├── hist/
    │   ├── scan-history.json       # Security scans history
    │   └── test-report-history.json # Test reports history (optional)
    └── runs/
        └── <channel>/              # e.g., "nightly", "main", "manual"
            └── <timestamp>/        # e.g., "20251121-161415"
                ├── scan-run.json           # Scan metadata
                ├── trivy-fs-results.json   # Trivy filesystem results
                ├── trivy-image-results.json # Trivy image results
                └── semgrep-results.json    # Semgrep results
```

**URL structure**:
- `/security-scans` - Main dashboard
- `/security-scans/channel/:channel` - Channel scan history
- `/security-scans/channel/:channel/run/:timestamp` - Individual scan details
- `/test-reports` - Test reports overview
- `/test-reports/channel/:channel` - Channel test reports

**Security model**:
- Isolation by repository: each repo has its own private Pages
- Data stored directly at `/data/`
- Private Pages enforced (deployment fails if Pages is public)

---

## Configuration

### Client configuration file

Create `.gh-security-toolkit/config.yaml` in your repository to customize toolkit behavior and organization branding:

```yaml
# .gh-security-toolkit/config.yaml
version: "1"

# Organization branding (displayed in dashboard)
organization:
  display_name: "Evolver Oy"
  logo_url: "https://evolver.fi/logo.svg"

# Repository info (displayed in dashboard)
repository:
  display_name: "My Application"

# Scanning defaults (can be overridden by action inputs)
scanning:
  trivy:
    severity: "MEDIUM,HIGH,CRITICAL"
  semgrep:
    configs:
      - "p/owasp-top-ten"
      - "p/java"

# Publishing defaults
publishing:
  retention_keep: 20
  retention_days: 90
```

**Configuration priority (highest to lowest):**

1. **Action inputs** - Workflow-specific overrides
2. **`.gh-security-toolkit/config.yaml`** - Repository-level defaults
3. **Native tool configs** - `trivy.yaml`, `.trivyignore`, `.semgrepignore`
4. **Toolkit defaults** - Built-in default values

### Ignoring findings (`.trivyignore`)

Trivy skips a finding when its ID appears in a `.trivyignore` file at the repository root. This is Trivy's own native mechanism — the toolkit does not add anything on top of it, it just runs Trivy with whatever `.trivyignore` it finds.

**Format:** one identifier per line — a CVE, an `AVD-*` misconfiguration ID, or a secret rule name. Blank lines and `#`-prefixed lines are comments and are skipped.

```
# .trivyignore

# Accept the risk: no fix available yet, low exploitability in our setup.
CVE-2018-14618

# False positive — this is a test fixture, not a real credential.
aws-account-id

AVD-DS-0002  # Base image runs as root; acceptable for this internal tool
```

**Always pair an ignored ID with a `#` comment explaining why**, on the line above or as a trailing comment on the same line. An ignore without a reason is indistinguishable later from one nobody remembers adding — the comment is what lets a future reviewer (or you, in six months) judge whether it still holds.

**Expiry — always set one for anything that is not a permanent accepted risk.** Append `exp:YYYY-MM-DD` after the ID:

```
# Waiting on upstream patch, tracked in JIRA-1234. Re-evaluate if still open.
CVE-2019-14697 exp:2026-12-31
```

Once the date passes, Trivy stops ignoring that ID and it reappears in scan results — the ignore expires instead of silently living forever. Reserve ID-only, no-expiry lines for findings you have deliberately decided to accept permanently (e.g. a vulnerability in a code path that is genuinely unreachable in this project), and say so in the comment.

**`.trivyignore.yaml` for anything more specific than an ID.** If an ignore needs to apply only to one file path, or only to one package (PURL) rather than every occurrence of an ID repo-wide, use the YAML form instead — it supports `paths`, `purls`, `statement` (the reason, as a field instead of a comment), and `expired_at` the same way:

```yaml
# .trivyignore.yaml
vulnerabilities:
  - id: CVE-2023-2650
    paths:
      - "vendor/legacy-lib/METADATA"
    statement: "Vendored copy, not exercised by any code path we call."
    expired_at: 2026-12-31

misconfigurations:
  - id: AVD-DS-0002
    statement: "Base image runs as root; acceptable for this internal tool."
```

**Trivy reads `.trivyignore.yaml` only when told to.** Its default ignore file is `.trivyignore`; the YAML file is used only when named with `--ignorefile` or with the `ignorefile` key in `trivy.yaml`. Neither `scanx` nor the CI action passes `--ignorefile`, so name it in `trivy.yaml` at the repository root, which both of them already pick up (or in the file `trivy_config` / `scanning.trivy.config` names). The path is relative to the repository root, where Trivy runs:

```yaml
# trivy.yaml
ignorefile: .trivyignore.yaml
```

Trivy uses one ignore file, so once `trivy.yaml` names `.trivyignore.yaml`, a plain `.trivyignore` next to it is no longer read: move its entries into the YAML file.

### Security scan action inputs

| Input | Description | Default |
|-------|-------------|---------|
| `channel` | Channel name for organizing scans | *Required* |
| `filesystem_paths` | Newline-separated list of paths to scan | `""` |
| `docker_image_ref` | Docker image reference (name:tag) to scan | `""` |
| `publish_to` | Where to publish: `github-release`, `github-pages`, or both | `github-pages` |
| `retention_days` | Days to retain results | `30` |
| `retention_keep` | Max results per channel | `10` |
| `trivy_severity` | Minimum severity to report | `MEDIUM,HIGH,CRITICAL` |
| `trivy_config` | Path to a Trivy config file, passed to Trivy as `--config`. Only needed for a file Trivy would not find by itself — one outside the repository root, or under another name such as `.trivy.yaml`. | `""` |
| `semgrep_configs` | Semgrep rule configurations | `p/owasp-top-ten,...` |
| `org_display_name` | Organization display name (overrides config.yaml) | `""` |
| `org_logo_url` | Organization logo URL (overrides config.yaml) | `""` |
| `repo_display_name` | Repository display name (overrides config.yaml) | `""` |

### Permissions required

```yaml
permissions:
  contents: write    # Release creation
  pages: write       # GitHub Pages deployment
  id-token: write    # Pages OIDC authentication
  actions: read      # Artifact history access
```

### Trivy configuration

Create `trivy.yaml` in your repository — **no leading dot**:

Trivy's own default config name is `trivy.yaml`. The dotted `.trivy.yaml` is a
convention elsewhere and Trivy does not look for it, so a file under that name
is read only when something passes `--config`. Local scans now pass it for
you if that is the name you have, and prefer `trivy.yaml` when both exist,
but `trivy.yaml` is the name to reach for.

Note the two files disagree about the dot, which is the trap: `.trivyignore`
*does* take one, and always worked.

CI runs Trivy from your repository root as well, so a `trivy.yaml` there is
found the same way. Two things differ from a local scan and are worth knowing:

- The scan action passes `severity`, `format`, `output`, `scanners` and
  `timeout` as explicit inputs, and an input beats the config file. Setting
  those keys in `trivy.yaml` will not change a CI scan.
- `scanning.trivy.config` in `.gh-security-toolkit/config.yaml` names a config
  file at some other path, for when the file is not in the root or is not
  called `trivy.yaml`.

`.trivyignore` needs no setting in either place: Trivy finds it by itself. `.trivyignore.yaml` does, see [Ignoring findings](#ignoring-findings-trivyignore).


```yaml
vulnerability:
  type:
    - os
    - library
severity:
  - CRITICAL
  - HIGH
  - MEDIUM
```

---

## Security considerations and data privacy

### Data privacy and air-gapped execution

**Your data stays with you - no external communication during scans:**

**Local development (Makefile):**
- **Offline scans**: Trivy runs with `--network=none` against the vulnerability databases in the shared host cache (`scanx db update`); the image carries the misconfiguration checks and Cosign's TUF cache
- **Read-only workspace mounts**: Your source code is mounted read-only (`:ro`) by default
- **Locked-down containers**: every scanner container runs as your own uid with `--read-only` (only `/tmp`, a tmpfs or for TruffleHog a volume removed with the container, and what is mounted for it are writable), `--cap-drop=ALL` and `no-new-privileges`
- **No Docker socket**: an image scan exports the image with `docker save` on the host and Trivy reads that file (`trivy image --input`), so no container gets access to the Docker daemon. The export needs about the image's size in free disk under `~/.cache/gh-security-toolkit/` while the scan runs, and is removed afterwards

**GitHub Actions CI/CD:**
- **Network communication only for publishing**: Results are published only to your own git repository's GitHub Releases/Pages
- **Optional integrations**: Slack notifications (if `SLACK_BOT_TOKEN` configured) and Dependabot API (if `dependabot_gh_token` provided)

**Scans keep your source code private.**

### Private GitHub Pages enforcement

GitHub Pages publisher **refuses to deploy** if Pages is configured as public:

```
Error: GitHub Pages is configured as PUBLIC
   This would expose security scan results to the internet.

   To fix:
   1. Go to Settings -> Pages
   2. Change visibility to "Private"
   3. Re-run this workflow
```

### Secret management

- Use GitHub Secrets for sensitive tokens (Slack tokens)
- Never commit real credentials to test fixtures

### Retention policies

Three independent retention mechanisms:

1. **GitHub artifact retention** (`retention_days`)
   - Artifacts auto-deleted after N days (GitHub enforced)
   - Default: 90 days for scan history, 1 day for temporary artifacts
   - Cannot be prevented (GitHub platform policy)

2. **Scan count retention** (`retention_keep: 10`)
   - Keeps only N newest full scan results per channel
   - Older scans removed from GitHub Pages data before deployment
   - Stats remain in `scan-history.json` (compact format)

3. **Artifact cleanup** (optional, `.github/workflows/clean-artifacts.yml`)
   - Scheduled workflow to cleanup old artifacts in the toolkit repository
   - Configurable retention per artifact type
   - Can be called from client repositories to clean toolkit artifacts

---

## Advanced topics

### Channel naming strategy

Channels are isolated scan histories. Good practices:

- `nightly-{branch}` - Daily scans per branch
- `pr-{number}` - Per-PR scans
- `release-{version}` - Release verification
- `manual` - Ad-hoc scans

**Rules:**
- Max 35 characters
- Only `a-z`, `A-Z`, `0-9`, `-`, `_`
- Cannot start/end with `-` or `_`

### Cross-branch scans

Same channel name across branches -> shared history:

```yaml
# main branch
channel: nightly-production

# develop branch
channel: nightly-production  # Same history!
```

---

## Local development of gh-security-toolkit

### Run JBang scripts

```bash
# Trivy summary
jbang scripts/trivy_summarize.java \
  trivy-results.json \
  50 \
  output-dir

# GitHub Pages builder
jbang scripts/github_pages_builder.java \
  scan-output/ \
  ./ \
  2025-11-09-120000Z \
  my-channel
```

### Dashboard architecture

The GitHub Pages UI is built with **React + Vite** as a single-page application:

- **Data Processing** (Java): `GitHubPagesBuilder.java` generates JSON files in `data/` directory
- **UI Rendering** (React): Dashboard reads `/data/*.json` files client-side using `fetch()`
- **Deployment**: Dashboard build artifact merged with data during GitHub Pages publishing
- **Routing**: `react-router-dom` for client-side navigation
- **Charts**: Apache ECharts via `echarts-for-react`
- **UI Components**: Material-UI (MUI)

**Tenant Modes** (build-time):

| Mode | Build Command | Data Path | URL Structure |
|------|--------------|-----------|---------------|
| Single-tenant | `npm run build` | `/data/` | `/security-scans/...` |
| Multi-tenant | `TENANT_MODE=multi-tenant npm run build` | `/data/<uuid>/` | `/:tenantPath/security-scans/...` |

**Routes** (single-tenant):
- `/` - Redirects to `/security-scans`
- `/security-scans` - Scan overview
- `/security-scans/channel/:channel` - Channel scan history
- `/security-scans/channel/:channel/run/:timestamp` - Scan details
- `/test-reports` - Test reports overview
- `/test-reports/channel/:channel` - Channel test reports

**Routes** (multi-tenant):
- `/` - Tenant selector
- `/:tenantPath/security-scans` - Tenant scan overview
- `/:tenantPath/security-scans/channel/:channel/run/:timestamp` - Scan details

**Development**:
```bash
cd dashboard
npm install
npm run dev                    # Single-tenant mode (default)

# Multi-tenant mode:
TENANT_MODE=multi-tenant MULTI_TENANT_CONFIG_PATH=./config.json npm run dev
```

### LocalStack S3 development

For local development with realistic multi-tenant data from S3, use LocalStack:

**Prerequisites:**
- Docker (for LocalStack container)
- AWS CLI (installed via `mise install`)

**Quick start:**
```bash
# One-command setup: starts LocalStack, creates buckets, uploads test data, starts dev server
make localstack-dev

# Or step by step:
make localstack-start          # Start LocalStack container
make localstack-setup          # Create S3 buckets with test data
cd dashboard && npm run dev:localstack  # Start dev server with S3 data
```

**Test data structure:**

LocalStack creates two S3 buckets with test data for two organizations:

| Bucket | Organization | Repositories |
|--------|--------------|--------------|
| `contoso-security-reports` | Contoso Corporation | frontend, backend |
| `acme-security-reports` | Acme Inc | frontend, backend |

Each repository contains:
- Security scan history (`hist/scan-history.json`)
- Test report history (`hist/test-report-history.json`)
- Individual scan runs with Trivy/Semgrep results
- JaCoCo and Surefire HTML test reports

**NPM scripts (in dashboard/):**
```bash
npm run localstack:start       # Start LocalStack container
npm run localstack:stop        # Stop LocalStack container
npm run localstack:setup       # Initialize buckets with test data
npm run localstack:logs        # View LocalStack logs
npm run dev:localstack         # Start Vite with LocalStack S3 data
```

**Makefile commands (from root or dashboard/):**
```bash
make localstack-start          # Start LocalStack
make localstack-stop           # Stop LocalStack
make localstack-setup          # Initialize S3 buckets
make localstack-dev            # Full workflow: start + setup + dev server
```

**Configuration:**

LocalStack tenant configuration is in `dashboard/localstack-config/tenant-registry.json`:
```json
{
  "tenants": [
    {
      "id": "contoso-uuid-001",
      "url_path": "contoso",
      "display_name": "Contoso Dashboard",
      "repositories": [
        {
          "id": "frontend",
          "data_base_url": "http://localhost:4566/contoso-security-reports/data/frontend"
        }
      ]
    }
  ]
}
```

---

## Examples

See individual action documentation:

- [Security Scan Action](actions/security-scan/action.yml)
- [Publish Test Reports Action](actions/publish-test-reports/action.yml)
- [Trivy Scanner](actions/scanner/trivy/action.yml)
- [Semgrep Scanner](actions/scanner/semgrep/action.yml)
- [GitHub Pages Publisher](actions/publisher/github-pages/README.md)
- [GitHub Release Publisher](actions/publisher/github-release/action.yml)

---

## License

MIT License - feel free to fork, extend, and reuse.
