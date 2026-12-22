# GitHub Pages publishing

`security-scan.yml` and `test-reports.yml` publish to the repository's
**private** GitHub Pages site: security scans and test reports in one
dashboard, with history per channel.

> **🔒 Security**: Private Pages (GitHub Enterprise Cloud) is required. The
> history job checks the site's visibility and **refuses to publish** if
> Pages is public.

## Jobs and permissions

Publishing is split so that the jobs that can write run nothing but GitHub's
own API and actions:

| Job | Permissions | Runs |
|---|---|---|
| `history` | `actions: read`, `pages: read` | inline `gh api` in the workflow file: refuses public Pages, finds the newest `__gh_security_toolkit__github_pages_site_data` artifact (from any earlier run); GitHub's `download-artifact` fetches it and `upload-artifact` hands it to this run |
| `build` | `contents: read` | `lib/pages/build-site.sh` from the pinned toolkit commit: restores the history, builds the dashboard from `dashboard/` (`npm ci`), runs `lib/pages/site-builder.ts`, archives the history; uploads the new site data (90 days) and the site |
| `deploy` | `pages: write`, `id-token: write` | `actions/deploy-pages`, nothing else |
| `cleanup` | `actions: write` | inline `gh api`: deletes the site data artifacts this run replaced |

The calling job's ceiling is therefore `contents: read`, `actions: write`,
`pages: write`, `id-token: write`.

## Why an artifact carries the history

GitHub Pages cannot be downloaded: every deployment replaces the whole site.
So the site's data -- `data/hist/scan-history.json` and the runs it keeps in
full -- travels from run to run as the artifact
`__gh_security_toolkit__github_pages_site_data` (`scan-history.tar.gz`).
`lib/pages/restore-history.sh` unpacks it only if it holds plain files and
directories with no absolute or `..` paths. An artifact is kept 90 days: a
site that sees no run for that long starts its history again.

`security-scan.yml` and `test-reports.yml` write the same site and the same
artifact, so do not run them at the same time in one repository.

## Structure

```
/                                   # GitHub Pages root
├── index.html                      # Dashboard SPA
├── 404.html
├── assets/
└── data/
    ├── hist/
    │   ├── scan-history.json       # Security scan history (compact stats, all runs)
    │   └── test-report-history.json
    └── runs/
        └── nightly-master/
            └── 20251107-033946/
                ├── scan-run.json
                ├── trivy-fs-results.json     # Trivy fs + config scans
                ├── trivy-image-results.json
                └── semgrep-results.json
```

## Configure GitHub Pages

1. Repository **Settings** → **Pages**
2. **Source**: GitHub Actions
3. **Visibility**: **Private** (GitHub Enterprise Cloud only)

Without GitHub Enterprise Cloud, use `scan.yml` (history, gating and Slack
through Actions artifacts) or `security-scan.yml` with `publish: artifact`.

## Usage

See [README, `security-scan.yml`](../README.md#security-scanyml-the-pages-dashboard)
and [`test-reports.yml`](../README.md#test-reportsyml). The build job writes
`scan-context.json` (channel, timestamp, branch, commit, run, display names
from `.gh-security-toolkit/config.yaml`) next to the reports; the site
builder reads its metadata from there.

## Deleting scans

`manage-artifacts.yml` with `operation: DELETE_SCAN` (inputs `scan_channel`,
`scan_timestamps`, `confirm_deletion: DELETE`) removes scans from the
history: one job downloads the site data (`actions: read`), one edits it with
`lib/pages/delete-scan.mjs` from the pinned commit (no permissions, the
runner's own Node), one
deletes the copies it replaced (`actions: write`). The next publishing run
deploys the result.

The channel must follow the same rule as `security-scan.yml`'s `channel`
and every timestamp must be `YYYYMMDD-HHMMSS`; `delete-scan.mjs` also skips
any channel or timestamp from the history that is not a plain name, so
nothing outside a run's directory under `data/runs/` is deleted. (The Java
version it replaced did not check: a history entry with a `../` timestamp,
or an empty one, deleted outside the run's directory or the whole channel.)

## Developer notes

The builder (`lib/pages/site-builder.ts`: TypeScript that Node 26 runs by
type stripping, built-in modules only) takes one JSON file written by `lib/pages/create-config.sh` from `scan-context.json`:

```json
{
  "input": {
    "outdir": "./results",
    "pagesRoot": ".",
    "dashboardBuildDir": "./dashboard-build"
  },
  "metadata": {
    "timestamp": "2025-11-20-120000Z",
    "channel": "test",
    "branch": "main",
    "repository": "owner/repo",
    "commitSha": "abc123",
    "scanId": "123456",
    "ciJobName": "Test",
    "ciJobUrl": "https://github.com/owner/repo/actions/runs/123456",
    "actorName": "username"
  }
}
```

Timestamps: `2025-11-21-055532Z` becomes the run directory `20251121-055532`;
ISO 8601 (`2025-11-19T17:56:24Z`) is accepted too. Scan history is limited to
500 entries; beyond that the oldest are removed.

The builder and `delete-scan.mjs` replaced Java versions (JBang, Gson 2.10.1)
after v3.0.0 and write exactly what those wrote, down to Gson's escaping
(`=` as `\u003d`) and number formatting, so a site carries on from history
either one wrote. `test/pages/run.sh` and `node test/pages/unit.mjs` check
them against the Java versions' recorded output; `test-findings.yml` runs
both.
