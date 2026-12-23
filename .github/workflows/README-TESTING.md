# Testing the toolkit's workflows

| Workflow | What it tests |
|---|---|
| `test-workflows.yml` | Calls `scan.yml`, `security-scan.yml` (`publish: artifact`) and `secret-scan.yml` as a caller would -- each from its own job, with a permissions ceiling, the project and a `docker save` image handed over as artifacts -- against a project with known findings, on amd64 and arm64; builds the Pages site from the security scan's results twice with `lib/pages/build-site.sh` to check the history carries over |
| `test-findings.yml` | `lib/trufflehog`, `lib/findings` (comparison, `fail-on`, baseline selection against a stub `gh` with decoy artifacts) and `lib/slack` with fixtures |
| `test-scanx-hook.yml` | The scanx pre-commit hook |
| `self-checks.yml` | `release.yml`'s version rules (`test/release/run.sh`), `check-no-actions.py`, `check-action-pins.py`, `check-no-expressions-in-run.py`, the pin checks, shellcheck, the dashboard's typecheck, tests, build and audit |

`release.yml` runs `test-workflows.yml` and `test-findings.yml` on the commit
to release, before a repository admin tags it.

Deploying to Pages is not tested from a pull request, which cannot deploy.
Try a change to the publishing jobs from a branch of a repository with
private Pages, calling the branch's commit.

The dashboard alone: `cd dashboard && npm run dev`, with test data from
`scripts/generate-test-scan-history.sh`, or LocalStack (`make localstack-dev`).
