# gh-security-toolkit Architecture Guide

> **Audience**: LLM agents and AI assistants working with this codebase
> **Purpose**: Comprehensive architectural overview for code understanding and modification

## Overview

**gh-security-toolkit** is a GitHub Actions-based security scanning framework that:
- Runs security scans (Trivy, Semgrep, Dependabot) on Docker images and filesystems
- Publishes results to GitHub Releases and/or GitHub Pages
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
| Trivy (CI action) | `actions/scanner/trivy/action.yml` `version:` | must equal the image's; the script fails otherwise |
| cosign | `int-manual-build-scanner-cli.yml` `ver_cosign` | version + sha256 per arch, Sigstore key |
| crane | `int-manual-build-scanner-cli.yml` `ver_crane` | release tag, built from source with the job's Go (setup-go 1.27.x); module and dependencies checked against sum.golang.org |
| TruffleHog | `int-manual-build-scanner-cli.yml` `ver_trufflehog` | version + sha256 per arch, signed checksums; unpacked with UPX in the build, and the unpacked binary's sha256 per arch pinned too |
| UPX (build only) | `int-manual-build-scanner-cli.yml` `ver_upx` | version + sha256 (upstream does not sign); a bump changes nothing if the unpacked TruffleHog hashes still match |
| Semgrep (image) | `cli/semgrep/requirements.in`, locked into `cli/semgrep/requirements.txt` by `make image/semgrep-lock` | every Python package by version and wheel hashes, wheels only (`--require-hashes --only-binary`), the same set for both architectures |
| Semgrep (CI action) | `actions/scanner/semgrep` `semgrep==` | must equal the image's; `check-semgrep-config.py` fails otherwise |
| Python (image) | `cli/apko.yaml` `python-3.X-base`; the build workflow's `--python-version`/`--abi`/`#!`; `Makefile` `SEMGREP_PYTHON` | all must agree; `check-semgrep-config.py` fails otherwise |
| Trivy checks bundle | `int-manual-build-scanner-cli.yml`, "Download Trivy misconfiguration checks" | manifest digest (unsigned upstream); build fails if not installed |
| BuildKit (build only) | `int-manual-build-scanner-cli.yml`, "Set up Buildx" | image digest |
| Sigstore TUF bootstrap (build only) | `int-manual-build-scanner-cli.yml`, cosign step | tuf-client version (go.sum DB), root.json by commit + sha256 |
| Scanner image used by `actions/scan` | `actions/scan/image.ref` | image digest, changed only by a release pull request; `release.yml` checks its build provenance and tags it (see SECURITY.md, Releasing) |
| Internal action references (`security-scan` and others calling siblings) | every `uses: Avarko/gh-security-toolkit/...` in `actions/` and `.github/workflows/` | one full commit SHA, the release's base, set by the release pull request with `scripts/check-internal-action-refs.py --set`; `release.yml` refuses a base whose actions differ from the release (see SECURITY.md, F-6 and Releasing) |
| trivy-db-helper | newest `helper-vX.Y.Z` in ghcr.io/avarko/trivy-incremental-dbs | cosign keyless signature from its release-helper.yml (that tag or main) carrying `release=<that tag>`, which helpers before helper-v1.3.2 lack; the binary's version stamp must name the tag; checksums in the artifact |
| OS layer (Wolfi packages) | `cli/apko.yaml` + `cli/apko.lock.json` | every package by version and checksum, verified against the committed Wolfi key (`cli/wolfi-signing.rsa.pub`); the build refuses a lock that does not match the config. `make image/lock` re-resolves to the newest packages |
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

crane is the exception: it is compiled from its tag with the build job's Go,
so it has no hashes and its stdlib is whatever 1.27.x setup-go provides. A
crane bump means checking that the new tag's go.mod `go` line is not newer
than that Go: the build runs with GOTOOLCHAIN=local and fails rather than
switch toolchains. Its dependencies can still carry vulnerabilities, so step 2
applies too, on a local `go install` build of the new tag.

Semgrep is the other exception: it is Python, so the bump is a new lock.
Change the version in `cli/semgrep/requirements.in` (and in the action), run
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

Moving the image's Trivy means moving the self-check's scanner and the Trivy
action's `version:` in the same commit.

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
    severity: "MEDIUM,HIGH,CRITICAL"
  semgrep:
    configs:
      - "p/owasp-top-ten"
      - "p/java"

publishing:
  retention_keep: 20
  retention_days: 90
```

### Configuration Priority (highest to lowest)

```
1. Action inputs          → Workflow-specific overrides
2. .gh-security-toolkit/  → Repository-level config
   └── config.yaml
3. Native tool configs    → trivy.yaml, .trivyignore, .semgrepignore
4. Toolkit defaults       → Built-in default values
```

### Data Flow: Config to Dashboard

```
1. security-scan action reads .gh-security-toolkit/config.yaml
2. Values merged with action inputs (inputs take priority)
3. Org metadata written to scan-context.json
4. create-config.sh extracts org metadata into builder-config.json
5. GitHubPagesBuilder.java passes to TenantResolver.resolve()
6. TenantRegistry updates tenant-registry.json with display names
7. Dashboard reads tenant-registry.json and displays org branding
```

## Repository Structure

```
gh-security-toolkit/
├── bin/scanx                   # Local scan command: POSIX sh wrapper, runs Makefile.scanners targets in the caller's cwd
├── libexec/                    # scanx's TruffleHog scan and pre-commit hook (script + in-container report filter)
├── install.sh / uninstall.sh   # Link / unlink bin/scanx into ~/.local/bin (SCANX_BIN_DIR)
├── Makefile.scanners           # The local scans (sec/ targets); used by scanx and by legacy Makefile includes
├── actions/
│   ├── security-scan/          # Main composite action for security scanning
│   │   └── action.yml          # Reads config, runs Trivy, Semgrep, publishes
│   ├── publish-test-reports/   # Composite action for test reports
│   │   └── action.yml          # Publishes JaCoCo/Surefire to GitHub Pages
│   ├── scanner/                # Security scanners
│   │   ├── trivy/              # Trivy (vulnerabilities + misconfigs)
│   │   ├── semgrep/            # Semgrep (SAST)
│   │   └── dependabot/         # Dependabot alerts fetcher
│   ├── summarizer/             # Aggregates scan results
│   ├── publisher/
│   │   ├── github-release/     # Publishes to GitHub Releases
│   │   └── github-pages/       # Publishes to GitHub Pages + builds dashboard
│   │       └── scripts/
│   │           └── create-config.sh  # Creates builder-config.json with org metadata
│   ├── builder/
│   │   └── dashboard/          # Builds React dashboard SPA
│   └── cleanup/                # Cleanup old releases/artifacts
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
│   └── github_pages_builder.java  # JBang script: processes scan data
└── src/main/java/fi/evolver/secops/githubPages/
    ├── GitHubPagesBuilder.java     # Main entry point (passes org metadata to TenantResolver)
    ├── ConfigParser.java           # Parses builder-config.json (includes org metadata)
    ├── TenantResolver.java         # Resolves tenant with optional display metadata
    ├── TenantRegistry.java         # Manages tenant UUID mappings + display names
    ├── model/                      # Data models (Java <-> TypeScript)
    │   ├── ScanHistory.java        # scan-history.json root
    │   ├── HistoryEntry.java       # Single scan entry
    │   ├── HistoryStats.java       # TypeScript-compatible stats
    │   ├── ScanStats.java          # Internal stats representation
    │   └── ScanMetadata.java       # Scan metadata
    ├── loader/                     # Load scan results from JSON
    └── transformer/                # Transform + aggregate findings
```

### Client Repository Structure (example)

```
my-app/
├── .gh-security-toolkit/
│   └── config.yaml             # Client configuration (org branding, defaults)
├── trivy.yaml                  # Native Trivy config (optional, NO leading dot:
│                               # .trivy.yaml is a convention Trivy does not
│                               # implement and will not find on its own)
├── .semgrepignore              # Native Semgrep ignores (optional)
├── .github/
│   └── workflows/
│       └── security.yml        # Workflow using security-scan action
└── src/
```

## Data Flow Architecture

### 1. Client Repository Workflow (New Architecture)

The security scan runs as a **composite action in the same job** as the build. No artifact upload/download needed:

```yaml
# client-repo/.github/workflows/security.yml
jobs:
  build-and-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pages: write
      id-token: write
      actions: read
    steps:
      - uses: actions/checkout@v7

      - name: Build Docker image
        run: docker build -t myapp:${{ github.sha }} .

      - name: Security scan
        uses: Avarko/gh-security-toolkit/actions/security-scan@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
        with:
          channel: "manual"
          filesystem_path: .
          docker_image_ref: myapp:${{ github.sha }}
          publish_to: "github-pages"
```

### 2. Security Scan Action Flow

```
┌─────────────────────────────────────────────────────────────┐
│ Composite Action: actions/security-scan                      │
├─────────────────────────────────────────────────────────────┤
│ 1. Setup directories                                         │
│ 2. Validate channel name                                     │
│ 3. Create scan-context.json metadata                         │
│ 4. Run Trivy scanner:                                        │
│    ├─ Filesystem scan (if filesystem_path provided)          │
│    └─ Image scan (if docker_image_ref provided)              │
│ 5. Run Semgrep scanner (if filesystem_path provided)         │
│ 6. Summarize results                                         │
│ 7. Publish to GitHub Release (if enabled)                    │
│ 8. Publish to GitHub Pages:                                  │
│    ├─ Download scan history artifact                         │
│    ├─ Restore to ./data/<tenant-uuid>/                       │
│    ├─ Apply retention (delete old runs)                      │
│    ├─ Build React dashboard                                  │
│    ├─ Run Java: merge new scan + update scan-history.json    │
│    ├─ Upload updated scan history artifact                   │
│    ├─ Upload security-dashboard-pages artifact               │
│    └─ Deploy to GitHub Pages                                 │
└─────────────────────────────────────────────────────────────┘
```

### 3. Key Architectural Change: No Artifact Upload/Download for Scan Targets

**Previous architecture** (reusable workflow):
```
Job 1 (build):
  - Build app
  - Upload filesystem artifact
  - Upload Docker image tar artifact

Job 2 (security-scan workflow):
  - Download filesystem artifact
  - Download Docker image tar artifact
  - docker load -i image.tar
  - Run scans
  - Publish results
```

**New architecture** (composite action):
```
Single Job (build-and-scan):
  - Build app
  - Build Docker image (stays in local daemon)
  - Run security-scan action:
    - Pass filesystem_path directly
    - Pass docker_image_ref directly (no tar needed!)
    - Run scans
    - Publish results
```

**Benefits:**
- No artifact upload/download overhead
- No tar packing/unpacking for Docker images
- Faster execution (single job)
- Simpler workflow configuration
- Docker image is scanned directly from daemon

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

## Trivy Scanner: docker_image_ref Input

The Trivy scanner accepts a **Docker image reference** (name:tag) directly, not a tar file:

```yaml
inputs:
  docker_image_ref:
    description: "Docker image reference (name:tag or ID) to scan. Must exist in local Docker daemon."
    required: false
    default: ""
```

This works because:
1. Composite action runs in the same job as the build
2. Docker daemon is shared across all steps in a job
3. Image built in step N is available in step N+1 without any transfer

Example:
```yaml
- name: Build image
  run: docker build -t myapp:latest .

- name: Security scan
  uses: Avarko/gh-security-toolkit/actions/security-scan@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
  with:
    docker_image_ref: myapp:latest  # Trivy scans this directly
```

## Data Models: Java <-> TypeScript Compatibility

### scan-history.json Schema

**Java produces** (`HistoryEntry.java`):
```java
public class HistoryEntry {
    public String channel;
    public String timestamp;  // "20251118-173823" (YYYYMMDD-HHMMSS format)
    public HistoryStats stats;
    public HistoryMetadata metadata;
}
```

**TypeScript expects** (`historyTypes.ts`):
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

**Critical**: `HistoryStats.from(ScanStats)` handles the Java -> TypeScript transformation.

### test-report-history.json Schema

**Java produces** (`TestReportHistory.java`):
```java
public class TestReportEntry {
    public String channel;
    public String timestamp;
    public HistoryMetadata metadata;
    public boolean hasJacoco;
    public boolean hasSurefire;
    public String dataPath;  // Path to report data directory
}
```

**TypeScript expects** (`testReportTypes.ts`):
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

## Retention Policies

### 1. `retention_keep` (Pages data retention)

- **What**: Limits full scan results in `/data/runs/<channel>/`
- **Default**: 10 scans per channel
- **Why**: Each scan = ~2 MB. Prevents GitHub Pages from growing indefinitely.
- **Note**: `scan-history.json` retains **all** scans (compact stats only).

**Result**: Dashboard shows all history (graphs), but only recent N scans have full JSON detail.

### 2. `retention_days` (Artifact retention)

- **What**: How long GitHub keeps artifacts
- **Scan history artifact**: 90 days (safety margin)
- **Other artifacts**: 1 day (ephemeral)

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
1. actions/configure-pages@v5       # Setup Pages metadata
2. actions/upload-pages-artifact@v3 # Upload site as .tar artifact
3. actions/deploy-pages@v4          # Deploy to Pages backend (not gh-pages branch)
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

```yaml
- uses: Avarko/gh-security-toolkit/actions/builder/dashboard@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
  # Outputs artifact: security-dashboard-build
```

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

**Cause**: `HistoryEntry.stats` is null.

**Fix**: Ensure `GitHubPagesBuilder.java` calls `transformer.extractStats()` and `HistoryStats.from()`.

### 3. TypeScript Schema Validation Fails

**Symptom**: Dashboard shows "Invalid scan history data".

**Cause**: Java serializes data in wrong format.

**Fix**: Match Java output to TypeScript `scanMetadataSchema` in `historyTypes.ts`. Use Zod error messages for debugging.

### 4. Retention Policy Confusion

**Symptom**: "Where did my old scans go?"

**Cause**: `retention_keep=4` deleted full scan JSONs from `/runs`, but stats remain in `scan-history.json`.

**Clarification**: This is expected. Graphs work, but clicking old scan shows "Data not found".

## Key Files Reference

| File | Purpose |
|------|---------|
| `actions/security-scan/action.yml` | Main composite action (reads client config) |
| `actions/publish-test-reports/action.yml` | Test reports composite action |
| `actions/scanner/trivy/action.yml` | Trivy scanner (filesystem + image) |
| `actions/scanner/semgrep/action.yml` | Semgrep SAST scanner |
| `actions/publisher/github-pages/action.yml` | Pages publisher |
| `actions/publisher/github-pages/scripts/create-config.sh` | Builder config creator (extracts org metadata) |
| `scripts/github_pages_builder.java` | Scan data processor (entry point) |
| `src/.../ConfigParser.java` | Builder config parser (includes org metadata) |
| `src/.../GitHubPagesBuilder.java` | Main builder (single-tenant mode) |
| `src/.../DataProcessor.java` | Processes scan data and writes to data root |
| `src/.../model/HistoryStats.java` | Java stats model |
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
# Trigger from client repo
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
- Recommendation: `retention_keep <= 10` per channel

## Security Notes

- **Private Pages required**: Prevents public exposure of vulnerability data
- **No secrets in artifacts**: Artifacts inherit repo visibility
- **CORS**: Not needed (same-origin fetch)
- **Zod validation**: Protects dashboard from malformed/malicious JSON

---

**Last updated**: 2025-11-23
**Version**: Added bundle optimization, ECharts tree-shaking, and single-tenant branding
**Maintainers**: evolver
**Questions**: See GitHub Issues or README.md
