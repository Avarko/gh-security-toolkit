# gh-security-toolkit Architecture Guide

> **Audience**: LLM agents and AI assistants working with this codebase
> **Purpose**: Comprehensive architectural overview for code understanding and modification

## Overview

**gh-security-toolkit** is a GitHub Actions-based security scanning framework that:
- Runs security scans (Trivy, Semgrep, TruffleHog) from one pinned scanner image, locally (`scanx`) and in CI
- In CI runs **only as reusable workflows** (`.github/workflows/{scan,security-scan,test-reports,secret-scan}.yml`); there are no composite actions, and `scripts/check-no-actions.py` keeps it so (SECURITY.md, Trust model)
- Compares each scan with the previous one (`findings.json`, Actions-artifact baseline) and publishes to a private GitHub Pages dashboard
- Provides a React dashboard for visualizing scan history with Apache ECharts
- Uses GitHub Actions Artifacts and GitHub Pages as persistence layer (no traditional database)

## Pinned components: check them whenever you work here

**Agents: whenever you work in this repository, whatever the task, run
`python3 scripts/check-tool-pins.py` early (a few seconds, no token) and
mention in one line any pin it reports as behind upstream.** Do not bump on
your own: a bump is the user's decision, made with the checks below. The
reason for asking every time is that pins go stale silently. Nothing about
the image changes when a CVE is published against a binary inside it, and
when these tools resolved `releases/latest` instead, the image got whatever
was newest on build day without anyone looking.

| Component | Pinned in | How |
|---|---|---|
| Trivy (image) | `int-manual-build-scanner-cli.yml` `ver_trivy` | version + sha256 per arch, cosign signature |
| Trivy (self-check scanner) | `self-checks.yml` `version:` | must equal the image's; the script fails otherwise |
| cosign | `int-manual-build-scanner-cli.yml` `ver_cosign` | version + sha256 per arch, Sigstore key |
| crane | `int-manual-build-scanner-cli.yml` `ver_crane` | release tag, built from source with the job's Go (setup-go 1.27.x); module and dependencies checked against sum.golang.org |
| TruffleHog | `int-manual-build-scanner-cli.yml` `ver_trufflehog` | version + sha256 per arch, signed checksums; unpacked with UPX in the build, and the unpacked binary's sha256 per arch pinned too |
| UPX (build only) | `int-manual-build-scanner-cli.yml` `ver_upx` | version + sha256 (upstream does not sign); a bump changes nothing if the unpacked TruffleHog hashes still match |
| Semgrep (image) | `cli/semgrep/requirements.in`, locked into `cli/semgrep/requirements.txt` by `make image/semgrep-lock` | every Python package by version and wheel hashes, wheels only (`--require-hashes --only-binary`), the same set for both architectures |
| Python (image) | `cli/apko.yaml` `python-3.X-base`; the build workflow's `--python-version`/`--abi`/`#!`; `Makefile` `SEMGREP_PYTHON` | all must agree; `check-semgrep-config.py` fails otherwise |
| Trivy checks bundle | `int-manual-build-scanner-cli.yml`, "Download Trivy misconfiguration checks" | manifest digest (unsigned upstream); build fails if not installed |
| BuildKit (build only) | `int-manual-build-scanner-cli.yml`, "Set up Buildx" | image digest |
| Sigstore TUF bootstrap (build only) | `int-manual-build-scanner-cli.yml`, cosign step | tuf-client version (go.sum DB), root.json by commit + sha256 |
| Scanner image used by the CI workflows and scanx | `image.ref` (repository root) | image digest, changed only by a release pull request; `release.yml` checks its build provenance and tags it (see SECURITY.md, Releasing) |
| trivy-db-helper | newest `helper-vX.Y.Z` in ghcr.io/avarko/trivy-incremental-dbs | cosign keyless signature from its release-helper.yml (that tag or main) carrying `release=<that tag>`, which helpers before helper-v1.3.2 lack; the binary's version stamp must name the tag; checksums in the artifact |
| OS layer (Wolfi packages) | `cli/apko.yaml` + `cli/apko.lock.json` | every package by version and checksum, verified against the committed Wolfi key (`cli/wolfi-signing.rsa.pub`); the build refuses a lock that does not match the config. `make image/lock` re-resolves to the newest packages |
| zizmor (image) | `int-manual-build-scanner-cli.yml` `ver_zizmor` | version + sha256 per arch (upstream's asset digests; GitHub release attestation, no Sigstore signature) |
| zizmor (self-check) | `self-checks.yml` `ver_zizmor` | must equal the image's; the script fails otherwise |
| apko (build only) | `int-manual-build-scanner-cli.yml` `ver_apko`; `.mise.toml` locally | version + sha256, Chainguard-signed checksums |

Before proposing a bump, check the candidate rather than its changelog:

1. **Toolchain and dependencies of the actual binaries**, both architectures:
   download them and run `go version -m`. go.mod is not enough: crane
   v0.22.0 was built with an older Go than its go.mod asked for.
2. **Known vulnerabilities**: `trivy rootfs --scanners vuln --severity
   HIGH,CRITICAL --ignore-unfixed` on the extracted binary, compared with the
   current pin. Newer is not automatically safer.
3. **TruffleHog ships UPX-packed**, which hides its build info from both
   `go version -m` and Trivy. The build unpacks it, so the image's self-check
   sees it, but a candidate has to be unpacked to be checked: `upx -d` with
   the pinned `ver_upx` (never running the binary), then check it like the
   others, and pin the unpacked file's sha256 per arch next to the tarball's.
   Trivy also skips a Go binary that is not executable: `chmod 0755` the
   extracted files first, or every count comes back 0.
4. **Record why**: the comment next to each pin says what it was chosen over
   and which known highs it still carries. Update it with the hashes.

**Scanning this repository does not scan the image.** `scanx scan` here sees
the working tree, and the image's OS packages are pinned only in
`cli/apko.lock.json`, which Trivy does not read. When you scan or review the
toolkit's security, also scan the image scanx runs, the digest in `image.ref`
(`docker pull` it, then `scanx scan trivy img <that ref>`), and the newest
`:main` build, and report fixable highs; for the OS
layer the fix is `make image/lock` and a rebuild. Check a new lock before it
ships: `make image/base`, then `scanx scan trivy img ghst-base:local-amd64`. A
CI-built image is in GHCR: `docker pull` it first, since `trivy img` scans
local images only. The same holds for any project you scan that builds an
image: build it and scan the image too.

crane is the exception: it is compiled from its tag with the build job's Go,
so it has no hashes and its stdlib is whatever 1.27.x setup-go provides. A
crane bump means checking that the new tag's go.mod `go` line is not newer
than that Go: the build runs with GOTOOLCHAIN=local and fails rather than
switch toolchains. Its dependencies can still carry vulnerabilities, so step 2
applies too, on a local `go install` build of the new tag.

Semgrep is the other exception: it is Python, so the bump is a new lock.
Change the version in `cli/semgrep/requirements.in`, run
`make image/semgrep-lock`, and check the candidate by installing the lock the
way the build workflow does (`pip install --target ... --platform ...
--require-hashes`) and running step 2 on that directory: Trivy reads the
installed packages' metadata. It does not see the shared libraries
`semgrep-core` bundles in `semgrep/bin/libs` (OpenSSL, curl and others, copied
in by auditwheel), so those are known only from Semgrep's release notes.
The wheel's `semgrep-core` also lists its build directory, `/src/...`, in
its RUNPATH; the build workflow resets that to `$ORIGIN/libs` with patchelf
and fails if any ELF file in the Semgrep tree searches for libraries outside
that tree (absolute, empty or escaping `$ORIGIN/..` entries) or names one by
path. Never mount a scanned repository at `/src`.

zizmor is Rust and not built with cargo-auditable, so neither `go version
-m` nor Trivy sees anything in the binary. Check a candidate by running step 2
on its source at the tag (`Cargo.lock`, `uv.lock`) instead, and pin the
release's own asset digests per arch.

Moving the image's Trivy means moving the self-check's scanner in the same
commit, and likewise for zizmor. CI scans run the image's own tools, so there is no separate CI pin.

## Core Concept: Channels

**Channels** are isolated scan streams identified by a string name (e.g., `manual`, `nightly`, `pr-123`). Each channel:
- Has independent scan history
- Can be configured with different retention policies
- Appears as a separate timeline in the dashboard

## Client Configuration System

### Configuration File

Client repositories can customize toolkit behavior via `.gh-security-toolkit/config.yaml`:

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
    # Only needed for a config Trivy would not find itself. A trivy.yaml in
    # the repository root is picked up without this, in CI and locally.
    config: "config/trivy.yaml"
    # scanning.trivy.severity is read but no longer filters a CI scan (v3);
    # set severity in trivy.yaml.
  semgrep:
    configs:
      - "p/owasp-top-ten"
      - "p/java"
```

### Configuration Priority (highest to lowest)

```
1. Workflow inputs        → config-overrides
2. .gh-security-toolkit/  → Repository-level config
   └── config.yaml
3. Native tool configs    → trivy.yaml, .trivyignore, .semgrepignore
4. Toolkit defaults       → Built-in default values
```

### Data Flow: Config to Dashboard

```
1. security-scan.yml's build job runs lib/security-scan/read-client-config.sh
2. Values merged with config-overrides (inputs take priority)
3. Org metadata written to scan-context.json
4. create-config.sh extracts org metadata into builder-config.json
5. lib/pages/site-builder.ts reads builder-config.json; it accepts the org
   fields but writes them nowhere (nor did the Java builder it replaced)
6. Dashboard reads /config/tenant-registry.json, if the site has one, and
   displays org branding; nothing in the build writes that file today
```

## Repository Structure

```
gh-security-toolkit/
├── bin/scanx                   # Local scan command: POSIX sh wrapper, runs Makefile.scanners targets in the caller's cwd
├── libexec/                    # scanx's TruffleHog scan and pre-commit hook (script + in-container report filter)
├── install.sh / uninstall.sh   # Link / unlink bin/scanx into ~/.local/bin (SCANX_BIN_DIR)
├── Makefile.scanners           # The scans (sec/ targets); used by scanx, by CI (lib/scan/scan.sh) and by legacy Makefile includes
├── image.ref                   # Scanner image the CI workflows run, by digest; changed only by a release PR
├── .github/workflows/
│   ├── scan.yml                # Reusable: baseline / scan / notify jobs
│   ├── security-scan.yml       # Reusable: history / build / deploy / cleanup jobs (Pages)
│   ├── test-reports.yml        # Reusable: same jobs, test reports; history/deploy/cleanup identical to security-scan.yml
│   ├── secret-scan.yml         # Reusable: TruffleHog, one contents: read job
│   ├── manage-artifacts.yml    # Reusable: LIST/GET/DELETE artifacts, DELETE_SCAN in three jobs
│   ├── clean-artifacts.yml     # Reusable: artifact retention
│   ├── test-workflows.yml      # Calls the reusable workflows as a caller would (both arches)
│   ├── test-findings.yml       # Tests lib/findings, lib/trufflehog, lib/slack with fixtures
│   └── release.yml, self-checks.yml, int-manual-build-scanner-cli.yml, ...
├── lib/                        # Everything the workflows' jobs run, checked out at job.workflow_sha
│   ├── scan/                   # scan.sh (Makefile.scanners in the pinned image), manifest.schema.json
│   ├── findings/               # findings.sh, run.sh (outputs, fail-on), fetch-baseline.sh (baseline job)
│   ├── trufflehog/             # trufflehog.sh, summary.sh
│   ├── slack/                  # from-findings.sh (notify job)
│   ├── security-scan/          # read-client-config.sh, create-scan-context.sh, pages-results.sh
│   ├── pages/                  # build-site.sh, site-builder.ts (+ gson-compat.mjs), delete-scan.mjs, restore-history.sh, archive-scan-history.sh, create-config.sh, validate-github-context.sh
│   └── test-reports/           # check-reports.sh, copy-reports.sh, create-landing-page.sh
├── docs/                       # pages.md, secret-scan.md, slack.md
├── dashboard/                  # React + TypeScript SPA
│   ├── src/
│   │   ├── features/scans/     # Scan visualization logic
│   │   │   ├── model/historyTypes.ts  # Zod schemas for scan-history.json
│   │   │   ├── charts/         # ECharts configurations
│   │   │   └── api/            # Data fetching from /data/*
│   │   └── lib/dataPath.ts     # Tenant path resolution
│   └── vite.config.ts
├── scripts/
│   ├── check-tool-pins.py      # Pinned tools vs newest upstream release (see "Pinned components")
│   ├── check-no-actions.py     # No action.yml, no toolkit refs by name, job permissions, shared Pages jobs identical
│   ├── check-action-pins.py    # Third-party uses: pinned by SHA, comments match
│   └── check-no-expressions-in-run.py
└── test/pages/                 # site-builder.ts and delete-scan.mjs against the Java versions' recorded output
```

### Client Repository Structure (example)

```
my-app/
├── .gh-security-toolkit/
│   └── config.yaml             # Client configuration (org branding, defaults)
├── trivy.yaml                  # Native Trivy config (optional, NO leading dot:
│                               # .trivy.yaml is a convention Trivy does not
│                               # implement; the scans pick it up only as a fallback)
├── .semgrepignore              # Native Semgrep ignores (optional)
├── .github/
│   └── workflows/
│       └── security.yml        # Build job + a job calling security-scan.yml
└── src/
```

## Data Flow Architecture

### 1. Client Repository Workflow

The scan runs as **jobs of the toolkit's reusable workflow**, never in the
caller's build job. The build job hands the image over as a `docker save`
artifact (and optionally the files to scan); the calling job sets a
permissions ceiling and passes no secrets except named ones.

```yaml
# client-repo/.github/workflows/security.yml
jobs:
  build:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - run: docker build -t myapp:scan . && docker save myapp:scan -o "$RUNNER_TEMP/image.tar"
      - uses: actions/upload-artifact@v7
        with:
          name: app-image
          path: ${{ runner.temp }}/image.tar
          retention-days: 1

  security-scan:
    needs: build
    uses: Avarko/gh-security-toolkit/.github/workflows/security-scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
    permissions:
      contents: read
      actions: write
      pages: write
      id-token: write
    with:
      channel: manual
      image-artifact: app-image
      image-ref: myapp:scan
```

### 2. security-scan.yml Flow

```
┌──────────────────────────────────────────────────────────────────┐
│ history  (actions: read, pages: read) -- inline gh api only       │
│          (every job also has contents: read, for the egress       │
│          firewall's policy file)                                  │
│   refuse public Pages; find newest site-data artifact; download   │
│   it (run-id + artifact-ids); re-upload in this run               │
├──────────────────────────────────────────────────────────────────┤
│ build    (contents: read)                                         │
│   checkout caller -> src/, toolkit at job.workflow_sha -> _toolkit│
│   fs-artifact -> fs/ (or scan src/); docker load image artifact   │
│   read-client-config.sh; lib/scan/scan.sh                         │
│   pages-results.sh + create-scan-context.sh -> results artifact   │
│   publish: pages -> build-site.sh: restore history, build         │
│     dashboard (npm ci), site-builder.ts, archive                  │
│   upload site data (90 days) + upload-pages-artifact              │
├──────────────────────────────────────────────────────────────────┤
│ deploy   (pages: write, id-token: write) -- deploy-pages only     │
├──────────────────────────────────────────────────────────────────┤
│ cleanup  (actions: write) -- inline gh api: delete replaced       │
│   site-data artifacts                                             │
└──────────────────────────────────────────────────────────────────┘
```

scan.yml has `baseline` (actions: read, contents: read; runs only
`lib/findings/fetch-baseline.sh` from the pinned commit), `scan`
(contents: read; scan.sh, optional TruffleHog, `lib/findings/run.sh`, results
artifact, optional `security-findings-<channel>` baseline upload) and `notify`
(contents: read only; Slack secret only).

### 3. Why not composite actions (v2)

v2 ran the scan as a composite action in the build job, to avoid artifact
transfer. A composite step inherits everything the job has: token
permissions, `id-token: write`, cloud credentials exported by earlier steps,
registry logins on disk. There are no step-level permissions, and a public
repository cannot restrict who calls an `action.yml`. v3 pays the artifact
hand-over (`docker save`, upload, `docker load`) for a job boundary. Do not
reintroduce an `action.yml` anywhere; `check-no-actions.py` fails on it.

### 4. GitHub Pages Data Structure

Deployed to `https://<org>.github.io/<repo>/` (Private Pages):

```
/
├── index.html                   # Dashboard SPA entry point
├── assets/
│   └── index-*.js               # Dashboard bundle (optimized: ~1.1 MB total across chunks)
├── favicon.ico
├── 404.html
└── data/
    ├── hist/
    │   ├── scan-history.json        # ALL scans stats (compact, grows ~1 KB per scan)
    │   └── test-report-history.json # Test reports (optional)
    └── runs/
        └── <channel>/
            └── <timestamp>/
                ├── scan-run.json              (~75 bytes)
                ├── trivy-fs-results.json      (~285 KB)
                ├── trivy-image-results.json   (~1.8 MB)
                └── semgrep-results.json       (~4 KB)
```

## Critical Architecture Pattern: GitHub Artifacts as Persistence

### Problem

GitHub Pages API does not support:
- Downloading current deployed content
- Incremental updates (append-only)
- Modifying individual files

Every `actions/deploy-pages@v4` call **replaces the entire site**.

### Solution: Artifact-Based Persistence

We use **GitHub Actions Artifacts** as a "database" to maintain state between workflow runs:

#### Artifact: `__gh_security_toolkit__github_pages_site_data`

- **Purpose**: Carries scan data forward between workflow runs
- **Contains**: `data/runs/`, `data/hist/scan-history.json`
- **Size**: ~400 KB (minimal, data-only)
- **Retention**: 90 days
- **Scope**: One per repository's GitHub Pages
- **Why needed**: GitHub Pages cannot be "downloaded" for incremental updates

**Workflow**:
```
Run N:   Download artifact -> Restore -> Add new scan -> Upload artifact -> Cleanup old
Run N+1: Download artifact -> Restore -> Add new scan -> Upload artifact -> Cleanup old
```

## Images: image-artifact and image-ref

The scan job cannot see the caller's Docker daemon (another runner). The
caller uploads one `docker save` tar as an artifact of the same run;
`image-artifact` names it and `image-ref` names the image (`name:tag`) inside
it. The scan job downloads it, `docker load`s it and checks the ref exists.
One platform per tar: scan an arm64 image with `runner: ubuntu-24.04-arm`.

## Data Models: Site Builder <-> Dashboard Compatibility

The site builder (`lib/pages/site-builder.ts`) replaced a Java one (JBang,
Gson 2.10.1) and writes byte for byte what that wrote, so existing sites and
their history carry on unchanged: Gson's lenient reading, HTML-safe pretty
printing (`=` as `\u003d`, no final newline, null members dropped) and JDK
17's `Double.toString` (`delete-scan.mjs` writes every number in the history
as a double: `5.0`) are reproduced in `lib/pages/gson-compat.mjs`.
`test/pages/` holds the Java versions' output as the expected result and
`test-findings.yml` runs it. One difference is on purpose: misconfiguration
checks that passed (`"Status": "PASS"`, in the reports because of
`--include-non-failures`) are not counted. A change to what the builder writes is a change
to those files, made on purpose; `JSON.stringify` is not a drop-in.

### scan-history.json Schema

**The builder writes** (`HISTORY_ENTRY` in `site-builder.ts`):
```typescript
{
  channel: string;
  timestamp: string;  // "20251118-173823" (YYYYMMDD-HHMMSS format)
  metadata?: { branch?: string; commit?: string; repository?: string };
  trivyFsResults?: { totalVulnerabilities: { CRITICAL, HIGH, MEDIUM, LOW } };
  trivyImageResults?: { totalVulnerabilities: { CRITICAL, HIGH, MEDIUM, LOW } };
  semgrepResults?: { totalErrors: number; totalWarnings: number; totalInfos: number };
}
```

**The dashboard expects** (`historyTypes.ts`):
```typescript
{
  channel: string;
  timestamp: string;
  metadata: { branch: string; commit: string; repository: string };
  trivyFsResults?: { totalVulnerabilities: Record<string, number> };
  trivyImageResults?: { totalVulnerabilities: Record<string, number> };
  semgrepResults?: { totalErrors: number; totalWarnings: number; totalInfos: number };
}
```

**Critical**: `historyResults()` in `site-builder.ts` counts the scanner
results into these fields.

### test-report-history.json Schema

**The builder writes** (`TEST_REPORT_HISTORY` in `site-builder.ts`):
```typescript
{
  channel: string;
  timestamp: string;
  metadata?: { branch?: string; commit?: string; repository?: string };
  hasJacoco: boolean;
  hasSurefire: boolean;
  dataPath?: string;  // Path to report data directory
}
```

**The dashboard expects** (`testReportTypes.ts`):
```typescript
{
  channel: string;
  timestamp: string;
  metadata: { branch: string; commit: string; repository: string };
  hasJacoco: boolean;
  hasSurefire: boolean;
  dataPath?: string;  // e.g., "data/runs/main/20251122-085346"
}
```

## Retention

- **Run details** (`/data/runs/<channel>/<timestamp>/`) and **history**
  (`scan-history.json`, `test-report-history.json`): the builder keeps at most
  `MAX_HISTORY_ENTRIES` (500, `site-builder.ts`) history entries.
- **Site data artifact**: 90 days; each run replaces the previous one (the
  cleanup job deletes the older copies).
- **Hand-over artifacts** between jobs of one run: 1 day.
- `publishing.retention_keep` / `retention_days` in config.yaml applied only
  to the GitHub Releases publisher, which v3 removed; they are ignored.

## Data Structure (GitHub Pages)

```
/data/
├── hist/
│   ├── scan-history.json       # Security scans history
│   └── test-report-history.json # Test reports history (optional)
└── runs/
    └── <channel>/<timestamp>/  # e.g., manual/20251121-161415
        ├── scan-run.json
        ├── trivy-fs-results.json
        ├── trivy-image-results.json
        └── semgrep-results.json
```

- Data stored directly at `/data/`
- URL structure: `/security-scans/channel/:channel/run/:timestamp`

## GitHub Pages Deployment

### Private Pages Requirement

**Security scans MUST use Private Pages** (GitHub Enterprise Cloud only).

Workflow validates:
```bash
gh api /repos/$REPO/pages | jq -r '.public'
# Must be 'false', else deployment fails
```

### Deployment Process

```
1. build job:  actions/upload-pages-artifact  # site as __gh_security_toolkit__github_pages_deployment
2. deploy job: actions/deploy-pages           # pages: write + id-token: write, nothing else runs
```

**Note**: Does NOT use `gh-pages` branch. Uses Pages API directly.

## Building Dashboard

### Local Development

```bash
cd dashboard
npm install
npm run dev    # http://localhost:5173
npm run build  # Output: dashboard/dist/
```

### Production Build (in workflow)

`lib/pages/build-site.sh` copies `dashboard/` from the pinned toolkit
checkout, runs `npm ci --engine-strict --ignore-scripts` and `npm run build`
(Node `>=26.15.1` from setup-node), and passes `dist/` to the site builder.

### Bundle Optimization

The dashboard uses several optimizations to keep bundle sizes manageable:

#### Code Splitting Strategy
- **Manual chunks**: Separates large libraries into dedicated chunks for better caching
  - `vendor`: React, React DOM, React Router
  - `mui`: Material-UI core and icons
  - `echarts`: Apache ECharts (lazy-loaded)
- **Lazy loading**: ECharts components load on-demand with Suspense fallbacks
- **Tree shaking**: Enabled for all dependencies, especially ECharts

#### Current Bundle Sizes (optimized)
```
index-*.js:     36.25 kB  (main app - fast initial load)
mui-*.js:      164.64 kB  (Material-UI components)
vendor-*.js:   543.13 kB  (React ecosystem)
echarts-*.js:  912.18 kB  (charts - lazy loaded)
```

#### Single-Tenant Branding

In single-tenant mode, the dashboard displays organization branding from the client repository's `.gh-security-toolkit/config.yaml`:

- **Organization display name**: Shows custom org name with GitHub org link
- **Repository display name**: Shows custom repo name with GitHub repo link
- **Logo**: Displays organization logo if configured
- **Format**: `Org Name (github-org) / Repo Name (github-repo) – Security dashboard`

The branding data flows from `.gh-security-toolkit/config.yaml` → `tenant-registry.json` → DashboardLayout component.

#### Adding New ECharts Chart Types

⚠️ **Important**: When adding new chart types to `dashboard/src/features/scans/charts/channelHistoryOptions.ts`:

1. **Update Vite config**: The current setup automatically tree-shakes ECharts, but if you add new chart types (bar, pie, etc.), verify bundle size doesn't grow excessively
2. **Test lazy loading**: Charts are lazy-loaded, so new chart types will automatically benefit from on-demand loading
3. **Monitor bundle**: Run `npm run build` and check that no chunk exceeds 1000KB (current warning limit)
4. **Consider alternatives**: For very large new chart libraries, consider lazy-loading them separately

**Current chart usage**: Only `line` charts are used, which keeps ECharts bundle optimized.

#### Performance Notes
- Initial app load: ~36KB (very fast)
- Charts load on-demand when viewing scan data
- Each library chunk cached separately for optimal cache reuse
- Gzipped sizes are ~60% smaller than raw bundle sizes

### Data Loading

Dashboard fetches data from **same origin**:
```typescript
// dashboard/src/features/scans/api/historyClient.ts
const url = `/data/hist/scan-history.json`;
const response = await fetch(url);
```

No API backend. Pure static site.

## Common Pitfalls

### 1. Artifact Overwrite Misconception

**Symptom**: Multiple `__gh_security_toolkit_github_pages_site_data` artifacts accumulate.

**Cause**: `upload-artifact@v4`'s `overwrite: true` **only works within a single workflow run**, NOT across runs.

**Fix**: Implemented automatic cleanup using GitHub API after successful upload.

### 2. Missing Stats in scan-history.json

**Symptom**: Dashboard graphs are empty.

**Cause**: The history entries have no `trivyFsResults` / `trivyImageResults` / `semgrepResults`.

**Fix**: Check that the results reached the builder's `outdir` under the names `copyResultFiles()` and `historyResults()` in `site-builder.ts` read.

### 3. TypeScript Schema Validation Fails

**Symptom**: Dashboard shows "Invalid scan history data".

**Cause**: The site builder writes data in the wrong format.

**Fix**: Match the builder's output to the dashboard's `scanMetadataSchema` in `historyTypes.ts`. Use Zod error messages for debugging.

## Key Files Reference

| File | Purpose |
|------|---------|
| `.github/workflows/security-scan.yml` | Reusable workflow: scans + Pages (reads client config) |
| `.github/workflows/test-reports.yml` | Reusable workflow: test reports to Pages |
| `.github/workflows/scan.yml` | Reusable workflow: scans, findings, baseline, Slack |
| `.github/workflows/secret-scan.yml` | Reusable workflow: TruffleHog |
| `lib/scan/scan.sh` | Runs Makefile.scanners in the image named by `image.ref` |
| `lib/pages/build-site.sh` | Dashboard build + site builder + history archive |
| `lib/pages/create-config.sh` | Builder config creator (extracts org metadata) |
| `scripts/check-no-actions.py` | Keeps the toolkit reusable-workflows-only |
| `lib/pages/site-builder.ts` | Site builder: dashboard merge, run data, history (Node, type stripping) |
| `lib/pages/gson-compat.mjs` | The Gson and JDK behaviours the builder's output depends on |
| `lib/pages/delete-scan.mjs` | Deletes scans from the site data (manage-artifacts.yml DELETE_SCAN) |
| `test/pages/run.sh`, `unit.mjs` | The builder and deleter against the Java versions' recorded output |
| `dashboard/src/config/tenantMode.ts` | Data path + data source configuration |
| `dashboard/src/router/createRouter.tsx` | Unified router factory |
| `dashboard/src/features/scans/model/historyTypes.ts` | TypeScript schemas |
| `dashboard/src/features/scans/api/historyClient.ts` | Data fetcher |
| `docker-compose.localstack.yml` | LocalStack container definition |
| `scripts/localstack-setup.sh` | S3 bucket setup script |
| `scripts/generate-localstack-test-data.sh` | Test data generator |
| `dashboard/localstack-config/tenant-registry.json` | LocalStack tenant config

## Testing

### Local Dashboard Test

```bash
# Generate test data
./scripts/generate-test-scan-history.sh

# Start dev server
cd dashboard && npm run dev

# Navigate to http://localhost:5173
```

### LocalStack S3 Development

For testing multi-tenant functionality with realistic S3 data, use LocalStack:

```bash
# One-command: start LocalStack + setup S3 buckets + start dev server
make localstack-dev

# Or step by step:
make localstack-start    # Start LocalStack container
make localstack-setup    # Create buckets with test data
cd dashboard && npm run dev:localstack  # Start with S3 data source
```

**LocalStack test data structure:**

```
contoso-security-reports (S3 bucket)
└── data/
    ├── frontend/          # Contoso frontend repo
    │   ├── hist/
    │   │   ├── scan-history.json
    │   │   └── test-report-history.json
    │   ├── runs/nightly-main/<timestamp>/
    │   │   ├── scan-run.json
    │   │   ├── trivy-fs-results.json
    │   │   └── semgrep-results.json
    │   └── test-reports/nightly-main/<timestamp>/
    │       ├── jacoco.html
    │       └── surefire.html
    └── backend/           # Contoso backend repo
        └── (same structure)

acme-security-reports (S3 bucket)
└── data/
    ├── frontend/          # Acme frontend repo
    └── backend/           # Acme backend repo
```

**Key files:**
- `docker-compose.localstack.yml` - LocalStack container definition
- `scripts/localstack-setup.sh` - S3 bucket creation and data upload
- `scripts/generate-localstack-test-data.sh` - Test data generator
- `dashboard/localstack-config/tenant-registry.json` - Multi-tenant config for LocalStack

**Environment variables (set in .mise.toml):**
```bash
AWS_ENDPOINT_URL=http://localhost:4566
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=test
AWS_DEFAULT_REGION=us-east-1
```

### Workflow Test

```bash
# The toolkit's own: calls each reusable workflow as a caller would
gh workflow run test-workflows.yml
# From a client repo
gh workflow run security.yml -f channel=test-$(date +%s)
```

## Debugging

### View scan-history.json

```bash
# From deployed Pages
curl https://<org>.github.io/<repo>/data/<tenant-uuid>/hist/scan-history.json | jq

# From artifact
gh run download <run-id> -n __gh_security_toolkit__github_pages_site_data
tar -xzf site-data.tar.gz
cat data/<tenant-uuid>/hist/scan-history.json | jq
```

### Validate TypeScript Schema

```bash
cd dashboard
npm run test -- historyTypes.test.ts
```

## Performance Considerations

- Each scan: ~2 MB (mostly trivy-image-results.json)
- Dashboard bundle: ~1.1 MB total (code-split: 34KB main + 912KB charts + 165KB MUI + 543KB vendor)
- GitHub Pages soft limit: ~1 GB (performance degrades beyond)

## Security Notes

- **Private Pages required**: Prevents public exposure of vulnerability data
- **No secrets in artifacts**: Artifacts inherit repo visibility
- **CORS**: Not needed (same-origin fetch)
- **Zod validation**: Protects dashboard from malformed/malicious JSON

---

**Last updated**: 2026-12-22
**Version**: v3: reusable workflows only, no composite actions
**Maintainers**: evolver
**Questions**: See GitHub Issues or README.md
