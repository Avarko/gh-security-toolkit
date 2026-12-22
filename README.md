# gh-security-toolkit

**Security scanning and reporting toolkit for GitHub Actions CI/CD and Makefile integration for local "shift left" scans during development.**

Provides reusable GitHub Actions workflows and a local `scanx` command for vulnerability scanning, misconfiguration detection, secret scanning and security reporting, with an optional private GitHub Pages dashboard.

---

## Table of contents

- [Overview](#overview)
- [scanx](#scanx)
- [Quick start](#quick-start)
- [CI: reusable workflows](#ci-reusable-workflows)
- [Use cases](#use-cases)
- [Architecture](#architecture)
- [GitHub Pages features](#github-pages-features)
- [Configuration](#configuration)
- [Security considerations](#security-considerations)
- [Advanced topics](#advanced-topics)
- [Local development](#local-development)
- [Examples](#examples)

---

## Overview

`gh-security-toolkit` runs industry-standard scanners from one pinned scanner image, the same locally (`scanx`) and in CI (reusable workflows). Results are JSON reports and a manifest, compared with the previous scan, and optionally published as interactive reports on the repository's private GitHub Pages.

**Key features:**
- **Multi-scanner support**: Trivy (filesystem, misconfigurations, container images), Semgrep Community Edition and TruffleHog
- **Isolated CI scans**: reusable workflows whose scanners run in a job of their own with `contents: read` only -- never inside your build job, with its tokens and cloud credentials (see [Why reusable workflows only](#why-reusable-workflows-only))
- **Regression gating and Slack** on any plan, with the previous scan kept as an Actions artifact
- **Channel-based organization**: separate scan histories per stream (nightly, PR, manual, etc.)
- **GitHub Pages dashboard** with scan history (private Pages required)
- **Local scans during development** with the `scanx` command (see [scanx](#scanx)); the Makefile include is legacy

---

## scanx

`scanx` runs the toolkit's local scans from any directory. Nothing is added to
the repository being scanned: no include, no fetched Makefile, no toolkit copy.
It is a thin wrapper around [`Makefile.scanners`](Makefile.scanners), so the
scans, the shared database cache, the provenance banner and the freshness
checks described below are the same ones.

### Install

Requires Docker, git 2.31+ and GNU make 4+ (macOS: `brew install make`, then
`export SCANX_MAKE=gmake`; Apple's git is new enough).

```bash
gh repo clone Avarko/gh-security-toolkit ~/.local/share/scanx
~/.local/share/scanx/install.sh        # links ~/.local/bin/scanx
```

`SCANX_BIN_DIR` changes the link directory. `install.sh` is safe to re-run and
warns when the directory is not on `PATH`; `uninstall.sh` removes the link.

### Commands

```bash
scanx scan                          # trivy fs + trivy config + semgrep + zizmor
scanx scan trivy fs                 # dependencies and secrets in the working tree
scanx scan trivy config             # IaC misconfigurations
scanx scan trivy img my-app:local   # a local Docker image
scanx scan trivy artifact build/libs/app.jar
scanx scan semgrep                  # SAST; needs network for semgrep.dev rulesets
scanx scan zizmor                   # GitHub Actions workflows (zizmor, offline audits)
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

> **Scan the image too, not only the repository.** `scanx scan` reads the
> working tree: dependency manifests and lockfiles, IaC, code, workflows. What
> a container image adds is invisible to it: the base image's operating
> system packages (glibc, openssl, ...), and anything a Dockerfile downloads
> or installs. A repository can scan clean while the image built from it
> carries fixable highs. If the project builds an image, build it and scan
> that as well:
>
> ```bash
> docker build -t my-app:scan .
> scanx scan trivy img my-app:scan
> ```
>
> `scanx scan trivy img` scans a local image: a registry image has to be
> pulled first (`docker pull <ref>`).
>
> For this toolkit itself the image is the scanner, and its OS packages are
> pinned only in `cli/apko.lock.json`, which Trivy cannot read. Scan the
> image scanx runs, the one `image.ref` names (`docker pull` that ref, then
> `scanx scan trivy img <ref>`), a newer build (`docker pull
> ghcr.io/avarko/gh-security-toolkit:main` first), and the OS layer a changed lock builds:
> `make image/base`, then `scanx scan trivy img ghst-base:local-amd64` (or
> `-arm64`). The published image went stale this way once, with fixed glibc
> highs that no repository scan could see.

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

`scanx scan` runs its four scans side by side and holds back what each one
prints. Each scan's output is shown when it has finished and every scan
before it has been shown, so it always comes in the same order (trivy fs,
trivy config, Semgrep, zizmor) and never mixed together. On a terminal a status line
shows which scans are still running; `--no-progress` turns it off. A scan's
stderr is shown before its stdout, so its "Full JSON report" line comes just
above its table. `GHST_SCAN_PARALLEL=0` runs them one after another instead,
with their output as it comes, for a machine where four scanners at once
do not fit in memory.

Each scan also leaves its full JSON report in `.scanx/` in the scanned
directory (`trivy-fs.json`, `trivy-config.json`, `trivy-artifact.json`,
`trivy-image.json`, `semgrep.json`, `zizmor.json`), overwritten by the next scan of the same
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
  `secret-scan.yml` reads in CI.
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
  warns and lets the commit through. Only a CI that runs `secret-scan.yml`
  (or `scan.yml` with `secret-scan: true`) scans the change again;
  `security-scan.yml` does not run TruffleHog. `SCANX_HOOK_STRICT=1` makes the hook block instead.
- **Speed:** about 2 seconds per commit on a GitHub runner, 4-6 on a laptop
  with Docker in a VM, mostly TruffleHog starting up. The
  hook does not update scanx first; the image is the clone's `image.ref`
  digest, pulled only if it is missing, and not at all with `SCANX_OFFLINE=1`. A commit with nothing to scan (a reword, a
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
"Checking for updates...": it fetches its own clone, moves it to the newest
release (a `vX.Y.Z` tag on `main`) and restarts itself if anything changed.
`scanx version` names the release. "Newest" is the release furthest along
`main`, not the highest number, so a tag put on an older commit is passed
over whatever its version. A clone installed on `main` moves to that release
on its first check and stays on releases from then on, in a detached HEAD,
moving only forward. A clone with local commits on `main`, or in the middle of
a bisect or rebase, is reported and left as it is; a shallow clone is not
updated (`git fetch --unshallow` fixes that). Until a release of
scanx that does this exists, a clone on `main` follows `main` as before.
The scanner image is the one the clone's `image.ref` names by digest, the
image the CI workflows of the same commit run; it changes only with a release
pull request, and is pulled once when it is not there. `__GHST_IMAGE=<ref>`
(on the command line or in the environment) runs another, e.g. a `:main`
build before it is released. A check that succeeded
holds for `SCANX_CHECK_INTERVAL_MINUTES` (10), so scans in quick succession do
not repeat it; `0` checks on every run. A clone with local commits or uncommitted changes
is reported and left as it is. If the network cannot be reached the scan goes
on with what is installed and says so; after 14 days without a confirmed-current
check, scans refuse, as described in [What keeps itself current](#what-keeps-itself-current);
on a release, "current" means the newest release scanx would move to.
Offline, each scan tries the registry once before going on.
`SCANX_NO_UPDATE=1` skips the check for one command; `SCANX_OFFLINE=1` is the
way out on an air-gapped machine. The databases refresh themselves as before.

What a release contains runs on your machine at your next scan, with no step
of yours in between, and the commits are not signature-checked. A release is
meant to be approved in the `release` environment, but until creating `v*`
tags is restricted to that workflow, anyone who can push a tag can make one on
`main`'s tip, and that runs too. A clone on another branch, or any clone with
`SCANX_FOLLOW=branch`, fast-forwards to its branch's upstream instead: that is
for work on scanx itself, and runs whatever lands on that branch. To return to
releases: `git -C <clone> switch main`, then `scanx update`. If `main` is ever
rewritten so that it no longer contains the release a clone is on, scanx says
so, `scanx update` fails, and the clone stays where it is until
`git -C <clone> switch -C main origin/main`. A clone detached on a commit no
release includes yet (a development checkout ahead of the newest release) is
not moved either and counts as stale: switch to `main`, or work on a branch
with `SCANX_FOLLOW=branch`.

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
==> gh-security-toolkit: image 'image.ref' published 2026-09-04 (pinned by digest), digest sha256:38a4dce76a2a, revision 2b8427fa9c17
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

- With the legacy include, pinning it to a release tag pins the scan commands,
  not the scanner: the include runs the `main` image, which can change under a
  fixed include. When the two differ, every scan says so. scanx and the CI
  workflows run the digest in `image.ref` instead.
- Upgrading to a scanx that pins `image.ref` leaves the `:main` image it used
  before in Docker; `docker rmi ghcr.io/avarko/gh-security-toolkit:main` drops
  it if you do not scan with it by hand.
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
| Scanner image | Docker | Under scanx: the digest in the clone's `image.ref`, pulled once when it is not there; when `image.ref` changes, the image it named before is removed unless something tags it or another scanx clone whose directory still exists last ran with it. CI and images named by hand remove nothing and no longer keep anything (records written by earlier versions still do). An image named by tag: `docker pull` when the last confirmed check is more than `__GHST_IMAGE_MAX_AGE_DAYS` (1) old (with `__GHST_IMAGE_MAX_AGE_MINUTES` set, as scanx does, that many minutes), or the last attempt found the registry unreachable more than `__GHST_IMAGE_UNREACHABLE_RETRY_MINUTES` (60) ago, so an offline machine waits on one registry timeout an hour. The image it replaces is removed if nothing else tags it. | Scan refuses once nothing has confirmed it for `__GHST_MAX_STALE_DAYS` (14). |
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

See [CI: reusable workflows](#ci-reusable-workflows) for scanning in GitHub Actions.

---

## CI: reusable workflows

From v3 the toolkit runs in CI only as **reusable workflows**, each called as a
job of its own. There are no composite actions to put in your build job any
more, and that is the point of the release.

| Workflow | What it does | Replaces (v2) |
|---|---|---|
| [`scan.yml`](.github/workflows/scan.yml) | `scanx scan`'s scans, `findings.json` compared with the previous scan, optional `fail-on` gate and Slack message. Publishes nothing | `actions/scan`, `actions/findings`, `actions/notify/slack` |
| [`security-scan.yml`](.github/workflows/security-scan.yml) | The same scans, published to the repository's private GitHub Pages dashboard with history | `actions/security-scan` |
| [`test-reports.yml`](.github/workflows/test-reports.yml) | JaCoCo and Surefire reports on the same dashboard | `actions/publish-test-reports` |
| [`secret-scan.yml`](.github/workflows/secret-scan.yml) | TruffleHog over a pull request's or push's commits, or the files | `actions/scanner/trufflehog` |
| [`manage-artifacts.yml`](.github/workflows/manage-artifacts.yml), [`clean-artifacts.yml`](.github/workflows/clean-artifacts.yml) | List, inspect and delete the toolkit's artifacts; delete scans from the dashboard history | (unchanged, permissions narrowed) |

### Why reusable workflows only

A composite action runs as steps of *your* job, and a step has everything its
job has: the `GITHUB_TOKEN` with all the job's permissions, `id-token: write`
if the job deploys, cloud credentials an earlier step exported into the
environment (`aws-actions/configure-aws-credentials` does exactly that),
registry and package-manager logins written to disk. GitHub Actions has no
permissions per step; the job is the only boundary. A security scan in the
build job therefore ran third-party scanners, over untrusted input, with the
power to push images and deploy.

A reusable workflow runs as jobs of its own, on fresh runners. The calling job
sets a `permissions:` ceiling that the workflow can only lower, secrets reach
it only when named, and nothing from your build job's environment or disk
crosses over except the artifacts you hand it. Inside, each toolkit workflow
splits its work so that only the jobs that need a permission have it (tables
in each workflow's header and in [SECURITY.md](SECURITY.md#trust-model)): the
scanners run with `contents: read` and nothing else.

The toolkit's own scripts are checked out in each job from
`job.workflow_repository` at `job.workflow_sha`: the commit you pinned in
`uses:`, never a branch, and never your repository's copy of anything.

A public repository cannot stop anyone from calling an `action.yml` it
contains, so keeping the composite actions "for internal use" was not an
option: there is none left, and
[`scripts/check-no-actions.py`](scripts/check-no-actions.py) fails the build if
one comes back.

### Calling a workflow

The same shape for every workflow:

- a job of its own, with `uses:` pinned to a release's **commit**, the version
  in a comment after it;
- a `permissions:` ceiling on that job: what the workflow's jobs ask for, no
  more (each example below lists it). GitHub checks it against every job of
  the called workflow, skipped ones included, so it is the same whatever the
  inputs skip;
- secrets by name only. **Never `secrets: inherit`**: it hands the workflow
  every secret the caller can read;
- the image and the files to scan handed over as artifacts of the same run,
  which needs no extra permission.

Recommended in the calling repository as well:

- **Publish from the default branch, from push, schedule or
  workflow_dispatch runs.** `publish: pages` refuses any other branch and
  any other event: the history is trusted only from such runs. A
  `pull_request_target` or `workflow_run` run also reports the default
  branch while it may carry a fork's code. Use `publish: artifact` elsewhere.
- **One publish at a time.** Each Pages publish starts from the newest site
  data and replaces it; two that overlap both start from the same history,
  and the later deploy drops the other's scan. Give the calling jobs of
  `security-scan.yml` and `test-reports.yml` one concurrency group:
  `concurrency: {group: pages-${{ github.repository }}, cancel-in-progress: false}`.
  A group holds one running and one pending job: a third that arrives while
  one waits cancels the waiting one, so space scheduled publishes apart.
- **One call per channel per run.** Result artifacts are named after the
  channel and the run attempt.
- **Default token read-only** (Settings, Actions, General, Workflow
  permissions), so a job gets write access only where it says so.
- **Cloud OIDC trust narrower than the repository.** A role that trusts
  `repo:<owner>/<repo>:*` can be assumed by any job of any workflow on any
  branch, including a pull request's. Trust a deployment environment
  (`repo:<owner>/<repo>:environment:prod`, with required reviewers) or the
  workflow that deploys (`job_workflow_ref`), and keep `id-token: write` off
  every job that does not deploy.

#### Handing over an image and files

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - run: ./build.sh
      - run: docker build -t app:scan .

      # One `docker save` tar per artifact, of one platform.
      - run: docker save app:scan -o "$RUNNER_TEMP/app.tar"
      - uses: actions/upload-artifact@v7
        with:
          name: app-image
          path: ${{ runner.temp }}/app.tar
          retention-days: 1

      # Optional: what to scan, instead of a fresh checkout of the commit.
      # The paths keep their layout under their common parent.
      - uses: actions/upload-artifact@v7
        with:
          name: app-files
          path: |
            target/
            pom.xml
            Dockerfile
            docker-compose*.yml
            .github/
          include-hidden-files: true   # .github/, .trivyignore and the like
          retention-days: 1
```

Without `fs-artifact` the workflow checks out the commit the run is for, with
`persist-credentials: false`, and scans that.

#### `scan.yml`: scan, compare, gate, notify

```yaml
  scan:
    needs: build
    uses: Avarko/gh-security-toolkit/.github/workflows/scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
      actions: read        # the previous scan's findings (baseline job only)
    with:
      channel: nightly
      image-artifact: app-image
      image-ref: app:scan
      fs-artifact: app-files
      # Save only from the default branch: a pull request's scan is not a
      # baseline. Artifacts from other branches are never read anyway.
      # Push and schedule runs of the default branch only: a
      # pull_request_target or workflow_run run reports the default branch
      # too while it may carry a fork's code.
      save-baseline: ${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'schedule') }}
      fail-on: HIGH        # fail only on NEW findings at HIGH or above; default none
      notify-on: high_and_critical
    secrets:
      slack-webhook-url: ${{ secrets.SECURITY_SLACK_WEBHOOK }}
```

| Job | Permissions | Runs |
|---|---|---|
| `baseline` | `actions: read`, `contents: read` | the toolkit's `lib/findings/fetch-baseline.sh`, `gh`, `jq`; nothing of your repository, no scanner |
| `scan` | `contents: read` | the scans, in the scanner image named by digest in [`image.ref`](image.ref); `findings.json` |
| `notify` | `contents: read` | the Slack script, with only the webhook or bot token |

| Input | Default | |
|---|---|---|
| `channel` | | Scan stream to compare with; empty: no comparison, no baseline |
| `path` | `.` | Directory to scan inside the checkout or `fs-artifact`; its `trivy.yaml`, `.trivyignore(.yaml)`, `.semgrep.yaml` and `.semgrepignore` apply |
| `fs-artifact` | | Artifact of this run with the files to scan |
| `image-artifact`, `image-ref` | | Artifact with one `docker save` tar, and the image's `name:tag` in it |
| `scanners` | `fs,config,semgrep` (+ `image`) | Subset to run |
| `secret-scan` | `false` | Also run TruffleHog over the files; its findings join `findings.json` |
| `fail-on-error` | `true` | Fail when a scanner did not complete or the database update failed. Findings never do |
| `save-baseline` | `false` | Upload `findings.json` as `security-findings-<channel>`, the next run's baseline. Not saved when `fail-on` fails the run |
| `baseline-branch` | default branch | Only artifacts from runs on this branch are a baseline |
| `baseline-workflow` | the calling workflow | Only artifacts from runs of this workflow file (`.github/workflows/<file>`) are a baseline: set it when a pull request workflow compares with a nightly one |
| `baseline-retention-days` | repository default | 1-90 |
| `fail-on` | `none` | `CRITICAL`, `HIGH`, `MEDIUM` or `LOW`: fail on new findings at or above it |
| `pr-config-from-base` | `true` | On `pull_request` runs, scan with the base commit's scanner configuration ([below](#pull-requests-and-scanner-configuration)) |
| `notify-on` | `critical_only` | `critical_only`, `high_and_critical` or `all` |
| `slack-channel` | | With the `slack-bot-token` secret instead of a webhook |
| `runner` | `ubuntu-24.04` | Runner of the scan job, e.g. `ubuntu-24.04-arm` for an arm64 image, or `ubuntu-24.04-firewall` ([egress firewall](#egress-firewall-technical-preview)) |
| `support-runner` | `ubuntu-24.04` | Runner of the `baseline` and `notify` jobs |

Outputs: `results-artifact` (the artifact with the reports, `manifest.json`,
`findings.json` and `FINDINGS.md`), `new-high-critical`, `has-previous`.

Only artifacts uploaded by push, schedule or workflow_dispatch runs of this
repository on its baseline branch (the run's commit on that branch), of the
same workflow file (or `baseline-workflow`), that called this toolkit's
`scan.yml`, are read: a pull request runs its own copy of the workflow, and
one from a fork, a `pull_request_target` or `workflow_run` run, or a tag named
like the branch could otherwise upload a baseline that hides its findings.
**A pull request workflow that compares with another workflow's baseline**
(a nightly one) gets none until `baseline-workflow` names that file. The
baseline job warns that it skipped those runs, but with no baseline there is
nothing new, so `fail-on` passes and Slack reports nothing new: set
`baseline-workflow` when you upgrade.

**Site data from runs that no longer qualify** stops `publish: pages`: when
none of the 20 newest site data artifacts comes from a qualifying run, the
history job fails rather than start the history over. That is the case after
upgrading if the last publishes ran from another event, through v2's
composite actions (which leave no `referenced_workflows`), or through the
toolkit under another repository name (a rename or transfer: the runs name
the old one). Look at the runs the job lists. If they are yours, keep a copy
of the newest artifact (`gh run download <run> -n
__gh_security_toolkit__github_pages_site_data`) and delete the listed ones;
the next publish then starts a new history. The old one cannot be carried
over: restoring it is exactly what the check refuses. Artifacts expire,
so run the workflow on a schedule; when the newest has expired, the next run
has nothing to compare with and becomes the new baseline. When `fail-on`
fails the run, the scan is not saved, so the regression keeps failing until it
is fixed or accepted. See [docs/slack.md](docs/slack.md) for the message.

**Reports.** `trivy-fs.json`, `trivy-config.json`, `trivy-image.json` and
`semgrep.json` (each only if its scanner ran) are the tools' native JSON.
`manifest.json` says which toolkit commit and image ran, the tool and
database versions, the target's commit and image, which of the project's
configuration files applied (a `.semgrep.yaml` replaces the default rulesets),
and for each scanner `ok`, `failed` or `skipped` -- the difference between "no
findings" and "did not run". Judge a scanner by its `status`, not by its
`file`: a Semgrep that failed still leaves its report, for the errors in it.
Its schema is [`lib/scan/manifest.schema.json`](lib/scan/manifest.schema.json).
A finding can be reproduced with `scanx scan` on the same commit.

#### Pull requests and scanner configuration

The scans honour the project's own files: `trivy.yaml`, `trivy-secret.yaml`
(Trivy's default secret config, which can disable rules), `.trivyignore`,
`.semgrep.yaml` (which replaces the default rulesets), `.semgrepignore`,
`.trufflehogignore`, and in `security-scan.yml`
`.gh-security-toolkit/config.yaml` and the Trivy config it names. Read from a
pull request, they would let it pass its own gate: an empty `.semgrep.yaml`
and Semgrep finds nothing. So on a `pull_request` run `scan.yml` and
`security-scan.yml` put the base commit's versions of these files back before
scanning (the checkout is the merge commit, fetched with its parents for
this). A change to them takes effect once it is merged; until then the job
summary says **This pull request changes scanner configuration: ...**, and
`manifest.json` records it under `target.pull_request_config`. A pull request
that adds an ignore for a false positive therefore still fails `fail-on`:
merge it past the check after review, or set `pr-config-from-base: false` to
scan with the pull request's files (the change is still reported).

What this does not cover:
- Files with an `fs-artifact` are the build's: their configuration is not
  compared, and the manifest says so.
- Files a configuration names, such as the rule directories in a
  `.semgrep.yaml` or a `trivy.yaml`'s `ignorefile`, and inline suppressions
  (`nosemgrep`, `trivy:ignore`) come from the pull request.
- A configuration reached through a symlink (the file, or a directory on its
  path, in the base or the pull request) is not followed: the run fails with
  an error naming it. Replace the link with the file, or set
  `pr-config-from-base: false`, which only reports.
- A `pull_request` run uses the pull request's copy of your workflow, which
  can drop the scan or `fail-on` altogether. This keeps the configuration
  change visible and the files from switching checks off quietly; enforcing a
  gate on pull requests needs CODEOWNERS review of `.github/` and these files,
  or a ruleset's required workflow.

`path` may contain only letters, digits and `. _ / @ + = , : ~ -`, and
`image-ref` only what an image reference can: the values reach `make`, which
would otherwise expand them.

#### `security-scan.yml`: the Pages dashboard

```yaml
  security-scan:
    needs: build
    uses: Avarko/gh-security-toolkit/.github/workflows/security-scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
      actions: write       # history (read) and removing the replaced site data
      pages: write         # deploy job only
      id-token: write      # deploy job only (actions/deploy-pages)
    with:
      channel: nightly-master
      image-artifact: app-image
      image-ref: app:scan
      fs-artifact: app-files
```

| Job | Permissions | Runs |
|---|---|---|
| `history` | `actions: read`, `pages: read`, `contents: read` | inline `gh api` (Pages must be private; newest site data) and GitHub's `download-artifact`/`upload-artifact` |
| `build` | `contents: read` | the scans, the dashboard build and the site builder, from the pinned toolkit commit |
| `deploy` | `pages: write`, `id-token: write`, `contents: read` | GitHub's `deploy-pages`, nothing else |
| `cleanup` | `actions: write`, `contents: read` | inline `gh api`: deletes the site data this run replaced |

`publish: artifact` skips Pages: the reports, renamed for the dashboard
(`trivy-fs-results.json` with the config scan's results merged in,
`trivy-image-results.json`, `semgrep-results.json`) and `scan-context.json`
are uploaded as `security-scan-<channel>-<run attempt>` (the `results-artifact`
output). The caller still grants the full ceiling above: GitHub checks it
against every job of a called workflow before running any, including the
history, deploy and cleanup jobs that `publish: artifact` skips; the job that
runs gets `contents: read` only. Other inputs: `config-overrides` (YAML or JSON overriding
the dashboard branding of `.gh-security-toolkit/config.yaml`), `runner` (the build
job's) and `support-runner` (history, deploy, cleanup). `test-reports.yml` takes
the same two.
Output: `results-artifact`, `page-url`.

Pages must be **private** (GitHub Enterprise Cloud); the history job refuses a
public site. See [docs/pages.md](docs/pages.md).

#### `test-reports.yml`

```yaml
  test-reports:
    needs: test
    uses: Avarko/gh-security-toolkit/.github/workflows/test-reports.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
      actions: write
      pages: write
      id-token: write
    with:
      channel: main
      reports-artifact: test-reports      # uploaded by the test job
      jacoco-path: target/site/jacoco     # inside the artifact
      surefire-path: target/reports
```

The same four jobs as `security-scan.yml`; its `history`, `deploy` and
`cleanup` jobs are the same, key for key, and `check-no-actions.py` keeps them
so. Both write the same site, so do not run them concurrently in one
repository.

#### `secret-scan.yml`

```yaml
  secret-scan:
    uses: Avarko/gh-security-toolkit/.github/workflows/secret-scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
    with:
      base: ${{ github.event.pull_request.base.sha || github.event.before }}
      head: ${{ github.event.pull_request.head.sha || github.sha }}
```

One job, `contents: read`, on `runner` (default `ubuntu-24.04`). See [docs/secret-scan.md](docs/secret-scan.md).

### Egress firewall (technical preview)

GitHub's native egress firewall limits where a job can connect. It runs
outside the runner VM, so a step with root access cannot turn it off. It is in
technical preview, Linux only, on standard runners through the label
`ubuntu-24.04-firewall`
([early access](https://github.com/github-early-access/actions-native-egress-firewall)).
Every job of these workflows can run on it: set `runner` and `support-runner`
(`runner` alone for `secret-scan.yml`) to `ubuntu-24.04-firewall`. Every job
asks for `contents: read`, because the firewall reads its policy with the
job's token and, without it, applies none and says nothing.

The policy is `.github/egress-firewall.yaml` in **your** repository, the
caller's, read from the ref the run started from. That holds for the jobs of
these called workflows too: a repository calling `security-scan.yml` at a
toolkit commit with no policy file had its own `mode: enforce` policy applied
to the toolkit's jobs (non-allowed traffic blocked, every scan completed). GitHub's own hosts (`github.com`, `codeload`,
`*.actions.githubusercontent.com`, Actions storage) are allowed by default.
What the toolkit needs besides, measured with `test-workflows.yml` on the
firewall runner in log mode and then passing in enforce mode:

```yaml
mode: enforce
allow:
  - api.github.com                        # gh in baseline/history/cleanup; setup-node
  - ghcr.io                               # scanner image, vulnerability databases, helper
  - pkg-containers.githubusercontent.com  # ghcr.io blobs
  - tuf-repo-cdn.sigstore.dev             # cosign's trust root, for the database signatures
  - semgrep.dev                           # registry rulesets (p/...); not needed with local configs only
  # publish: pages only: the dashboard and site build
  - release-assets.githubusercontent.com  # the Node download (setup-node)
  - registry.npmjs.org                    # the dashboard's npm packages
  # notify, with a Slack webhook or bot token
  - hooks.slack.com
  - slack.com
```

Add what your own jobs in the same workflow need. Start with `mode: log` or
`mode: audit` and read the `firewall-decisions-*` artifacts of a run. The
blocked NTP packets (port 123) and the runner's own DNS probes of
`pkg.github.com` and `copilot-proxy.githubusercontent.com` that enforce mode
records break nothing. `deploy-pages` and Slack were not run in the
measurement; they are listed from what they call.

An allow list that contains `github.com` cannot stop a leak through GitHub
itself: logs, artifacts, the API. The firewall is a layer on top of the job
split above, not a replacement for it.

### Which ref to pin

Pin by commit, with the release after it, and let Dependabot propose each new
release:

```yaml
uses: Avarko/gh-security-toolkit/.github/workflows/scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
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

Every release names its commit on its [release page](https://github.com/Avarko/gh-security-toolkit/releases).

| Pin | You get |
|---|---|
| The release's commit, `# v3.x.y` after it | Exactly that release: its workflows, every script they check out (from `job.workflow_sha`, the same commit) and the scanner image; Dependabot proposes the next as a pull request. **Recommended** |
| `@v3.x.y` | The same release by name. Release tags are immutable here, but an organization that requires SHA pins refuses a tag |
| `@v3` | Every compatible release on your next run after `v3` is moved to it, with no review on your side |
| `@main` | Every merge, released or not. Do not |

A tag is a pointer that whoever controls this repository's account or tokens
can move, and a moved tag reaches every caller on its next run. A commit
cannot be moved, so a new release reaches you only through a pull request you
merge. The toolkit's workflows call none of each other by name, so the commit
you pin is all of the toolkit that runs. See [SECURITY.md](SECURITY.md#6-releasing).

Within v3 the inputs, outputs, artifact names, report file names and the
manifest's and `findings.json`'s existing fields keep their names, types and
meaning. Fields, files, inputs and scanners may be added, so a reader should
ignore what it does not know. A change that would break a reader is v4.

### Migrating from v2

**v2 is deprecated for security reasons and frozen**: its composite actions
run inside the caller's job with all of that job's permissions and
credentials. It gets no further releases; move to v3. `v1` is frozen too.

1. Move the scan out of the build job into a job of its own that calls the
   workflow, with a `permissions:` ceiling (above).
2. Hand the image over with `docker save` and `upload-artifact`; the scan
   job cannot see your build job's Docker daemon.
3. Map the inputs:

| v2 | v3 |
|---|---|
| `actions/security-scan` `scan_filesystem_paths` | `security-scan.yml` `fs-artifact`: upload the same paths as one artifact (multi-line `path:`), or leave it out to scan the checkout |
| `scan_docker_image_ref` | `image-artifact` + `image-ref` |
| `publish_to: github-pages` | the default (`publish: pages`) |
| `publish_to: github-release` | removed, with the release baseline: use `scan.yml` with `save-baseline` |
| `config-overrides` / `org_display_name` and the like | `config-overrides` |
| `actions/publish-test-reports` `jacoco_report_path`, `surefire_report_path` | `test-reports.yml` `reports-artifact` + `jacoco-path`, `surefire-path` (inside the artifact) |
| `actions/scan` + `actions/findings` + `actions/notify/slack` | one `scan.yml` call: `channel`, `save-baseline`, `fail-on`, `notify-on`, secret `slack-webhook-url` (or `slack-bot-token` + `slack-channel`) |
| `actions/findings` `baseline: release` | removed; the Actions-artifact baseline is the only one |
| `actions/scanner/trufflehog` `scan_type`, `fail_on_findings`, ... | `secret-scan.yml` `scan-type`, `fail-on-findings`, ... (hyphens) |
| `actions/scanner/dependabot`, `actions/summarizer`, `actions/scanner/trivy`, `actions/scanner/semgrep`, the Slack Pages-history mode | removed: the scans run from the scanner image, as `scanx` runs them |

4. `.gh-security-toolkit/config.yaml`: `scanning.trivy.severity` no longer
   filters a CI scan, which reports every severity like `scanx` does; set
   `severity` in `trivy.yaml` instead. `scanning.trivy.config` still works: the
   file it names is used as the scan root's `trivy.yaml` when the root has
   none. `scanning.semgrep.configs` is passed on to `security-scan.yml`'s Semgrep.
5. Calls of `manage-artifacts.yml` and `clean-artifacts.yml` need
   `permissions: { actions: write }` on the calling job; they ask for nothing
   more.

---

## Use cases

### 1. **Shift left development**
> "As a developer, I want to easily run local vulnerability scans to assess the impact of updates to Docker images, Terraform, application libraries, and utility scripts."

Enable and run local scans with just a few additional lines in the Makefile.

### 2. **Manage findings lifecycle**
> "As a developer, I want to configure which vulnerabilities and misconfigurations to report, so the results remain actionable."

The scanners read `trivy.yaml`, `.trivyignore` and `.semgrepignore` from your repository when you provide them; the toolkit ships none of them.

### 3. **Nightly Continuous Scans**
> "As a security engineer, I want nightly scans of all main branches with historical diffs and alerts to Slack."

Call `scan.yml` from a scheduled workflow to:
- scan the built containers and the build output,
- keep the reports as artifacts,
- compare with the previous scan,
- and send the new findings to Slack.

### 4. **Historical Scan Tracking**
> "As a team, I want to track security scan results over time to understand our security posture trends."

`security-scan.yml` publishes scan results to the repository's private GitHub Pages, with historical scan comparisons across channels.

### 5. **Multi-Channel Notifications**
> "As an (secops) engineering lead/product owner, I want summarized vulnerability reports automatically sent to Slack and GitHub."

Currently provides integration to Slack. Other notifications easy to add.

### 6. **Security Baseline Across Repos**
> "As a platform team, I want a reusable, uniform scanning standard across all projects."

The toolkit provides opinionated, versioned reusable workflows and a local `scanx` command you can apply with varying levels of enforcement.


---

## Architecture

```
gh-security-toolkit/
├─ .github/workflows/
│  ├─ scan.yml                  # Reusable: scans, findings, gate, Slack
│  ├─ security-scan.yml         # Reusable: scans published to Pages
│  ├─ test-reports.yml          # Reusable: JaCoCo/Surefire to Pages
│  ├─ secret-scan.yml           # Reusable: TruffleHog
│  ├─ manage-artifacts.yml      # Reusable: inspect/delete artifacts and scans
│  ├─ clean-artifacts.yml       # Reusable: artifact retention
│  └─ ...                       # The toolkit's own CI, release and image build
│
├─ lib/                         # What the workflows' jobs run, checked out at job.workflow_sha
│  ├─ scan/                     # scan.sh (Makefile.scanners in the pinned image), manifest schema
│  ├─ findings/                 # findings.json, comparison, baseline fetch
│  ├─ trufflehog/               # secret scan and its summary
│  ├─ slack/                    # Slack message from findings.json
│  ├─ security-scan/            # client config, scan context, reports for the dashboard
│  ├─ pages/                    # site builder (Node), scan deletion, history restore and archive
│  └─ test-reports/             # test report preparation
│
├─ image.ref                    # The scanner image a release runs, by digest
├─ bin/scanx, libexec/          # Local scan command
├─ Makefile.scanners            # The scans, shared by scanx and CI
├─ cli/                         # Scanner image definition (apko, Semgrep lock)
├─ scripts/                     # self-checks
├─ dashboard/                   # React + Vite SPA for the Pages UI
├─ docs/                        # Pages, secret scan and Slack details
└─ test/pages/                  # site builder and scan deletion against recorded output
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

# Scanning defaults (security-scan.yml)
scanning:
  trivy:
    config: "config/trivy.yaml"   # only for a file not called trivy.yaml in the root
  semgrep:
    configs:
      - "p/owasp-top-ten"
      - "p/java"

```

**Configuration priority (highest to lowest):**

1. **Workflow inputs** (`config-overrides`) - Workflow-specific overrides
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

**Trivy reads `.trivyignore.yaml` only when told to.** Its default ignore file is `.trivyignore`; the YAML file is used only when named with `--ignorefile` or with the `ignorefile` key in `trivy.yaml`. Neither `scanx` nor the CI workflows pass `--ignorefile`, so name it in `trivy.yaml` at the repository root, which both of them already pick up (or in the file `scanning.trivy.config` names). The path is relative to the repository root, where Trivy runs:

```yaml
# trivy.yaml
ignorefile: .trivyignore.yaml
```

Trivy uses one ignore file, so once `trivy.yaml` names `.trivyignore.yaml`, a plain `.trivyignore` next to it is no longer read: move its entries into the YAML file.

### Trivy configuration

Create `trivy.yaml` in your repository — **no leading dot**:

Trivy's own default config name is `trivy.yaml`. The dotted `.trivy.yaml` is a
convention elsewhere and Trivy does not look for it, so a file under that name
is read only when something passes `--config`. Local scans now pass it for
you if that is the name you have, and prefer `trivy.yaml` when both exist,
but `trivy.yaml` is the name to reach for.

Note the two files disagree about the dot, which is the trap: `.trivyignore`
*does* take one, and always worked.

CI runs the same scans as `scanx`, from the scanned directory's root, so a
`trivy.yaml` there applies the same way in both. For `security-scan.yml`,
`scanning.trivy.config` in `.gh-security-toolkit/config.yaml` names a config
file at some other path; it is used as the root's `trivy.yaml` when the root
has none.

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
- **Isolated jobs**: the scanners run in a job of their own with `contents: read` only; the jobs that read artifacts, deploy Pages or delete artifacts run no scanner and none of your repository's code
- **Network communication only for databases and publishing**: the vulnerability databases are fetched; results go only to your own repository's artifacts and private Pages
- **Optional integrations**: Slack notifications, from a job with no GitHub permissions that receives only the Slack secret

**Scans keep your source code private.**

### Private GitHub Pages enforcement

`security-scan.yml` and `test-reports.yml` **refuse to deploy** if Pages is configured as public:

```
Error: GitHub Pages is configured as PUBLIC
   This would expose security scan results to the internet.

   To fix:
   1. Go to Settings -> Pages
   2. Change visibility to "Private"
   3. Re-run this workflow
```

### Secret management

- Use GitHub Secrets for sensitive tokens (Slack tokens), and pass them to the workflows by name, never with `secrets: inherit`
- Never commit real credentials to test fixtures

### Retention policies

1. **Site data artifact**: the dashboard's data is carried from run to run in the
   `__gh_security_toolkit__github_pages_site_data` artifact, kept 90 days;
   each run deletes the copies it replaced. A site with no run for 90 days
   starts its history again.
2. **Baselines**: `security-findings-<channel>` artifacts, kept
   `baseline-retention-days` (the repository's default when 0).
3. **Artifact cleanup** (optional, `.github/workflows/clean-artifacts.yml`):
   a reusable workflow that keeps the newest N of each of the toolkit's
   artifact types.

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

### Run the site builder

```bash
# A pages root from scan results and scan-context.json (Node >= 26.15.1)
mkdir -p pages-root && cd pages-root
../lib/pages/create-config.sh ../scan-output ../builder-config.json "" ../dashboard/dist
node ../lib/pages/site-builder.ts ../builder-config.json

# Its tests: the builder and delete-scan.mjs against the recorded output
test/pages/run.sh && node test/pages/unit.mjs
```

### Dashboard architecture

The GitHub Pages UI is built with **React + Vite** as a single-page application:

- **Data Processing** (Node): `lib/pages/site-builder.ts` generates JSON files in `data/` directory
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

- [`scan.yml`](.github/workflows/scan.yml), [`security-scan.yml`](.github/workflows/security-scan.yml), [`test-reports.yml`](.github/workflows/test-reports.yml), [`secret-scan.yml`](.github/workflows/secret-scan.yml): each header has a calling example
- [`test-workflows.yml`](.github/workflows/test-workflows.yml): the toolkit's own test, calling each workflow as a caller would
- [GitHub Pages publishing](docs/pages.md), [Secret scan](docs/secret-scan.md), [Slack](docs/slack.md)

---

## License

MIT License - feel free to fork, extend, and reuse.
