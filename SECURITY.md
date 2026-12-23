# Security

How this toolkit is built to be trustworthy, where its trust boundaries are, and
what is currently known to be wrong with it.

The toolkit reports on other people's security, so the standard it is held to
here is higher than for an ordinary library: a scanner that can be made to lie,
or that can be turned against the repository running it, is worse than no
scanner, because it is believed.

## Reporting a vulnerability

Report privately to the maintainers rather than opening a public issue. Include
the affected component (workflow, image, dashboard or database
pipeline), what an attacker controls, and what they gain.

---

## 1. What this is, and who can attack it

The toolkit has four parts, and they have different attackers:

| Component | Runs where | Attacker of interest |
|---|---|---|
| Reusable workflows (`.github/workflows/{scan,security-scan,test-reports,secret-scan,manage-artifacts,clean-artifacts}.yml`, and `lib/**` they run) | The consumer's GitHub Actions runners, in jobs of their own, with the permissions each job names under the caller's ceiling | Anyone who can influence a value the consumer wires into a workflow input -- on a public repository, anyone who can open a pull request -- and anyone who can put content in what is scanned |
| Scanner image (`ghcr.io/avarko/gh-security-toolkit`) | The consumer's runner and developer machines | Anyone who can push to the registry, or upstream of a bundled binary |
| Vulnerability databases (`ghcr.io/avarko/trivy-incremental-dbs`) | Pulled by every scan | Anyone who can push to that registry |
| Dashboard (`dashboard/`) | A static site read by humans | Anyone who can write scan output into the published data root |

Two consequences shape everything below.

**The workflows are a library, so they cannot assume a careful caller.** A
consumer decides what to pass as `channel`, `base` or `image-ref`. Some of
those values will come from event data, because that is the obvious way to wire
a CI integration. A workflow that is only safe when its caller is careful is
not safe.

**The vulnerability database decides every verdict.** A doctored database does
not produce a wrong-looking answer. It produces a clean one.

---

## Trust model

From v3 the toolkit runs in CI **only as reusable workflows**. There is no
composite action in the repository, and `scripts/check-no-actions.py` fails
the build if one appears.

**Why not composite actions.** A composite action's steps run inside the
caller's job, and a step has everything the job has: the `GITHUB_TOKEN` with
all of the job's permissions, `id-token: write` (and with it whatever cloud
role trusts the repository), credentials an earlier step exported into the
environment (`configure-aws-credentials` does), registry and package-manager
logins on disk. GitHub Actions has no per-step permissions; the job is the
only isolation boundary. Up to v2 the toolkit's scanners -- third-party
binaries parsing untrusted input -- ran in callers' build and deploy jobs with
exactly that reach. v2 moved to composite actions from an earlier reusable
workflow for convenience (no artifact hand-over), not for any security reason.

Keeping them "internal" was not possible either: a public repository cannot
restrict who calls an `action.yml` it contains. So they are gone.

**What a reusable workflow gives.** It runs as jobs of its own, on fresh
runners. The caller's `permissions:` on the calling job is a ceiling the
workflow can only lower; secrets arrive only when named (the documentation
never uses `secrets: inherit`); nothing from the caller's other jobs crosses
over except the artifacts it uploads. Each workflow sets `permissions: {}` at
the top and every job names its own, so a job that leaves the key out does not
inherit the ceiling (`check-no-actions.py` checks both). GitHub checks the
ceiling against every job of the called workflow before running any, skipped
ones included: a calling job grants the workflow's full set even when the
inputs skip the jobs that use it (`publish: artifact` skips the Pages jobs).

**What each job runs, and with what.**

Every job of `scan.yml`, `security-scan.yml`, `test-reports.yml` and
`secret-scan.yml` asks for `contents: read` too: GitHub's egress firewall
reads its policy with the job's token (README, "Egress firewall"). On the
baseline, notify, history, deploy and cleanup jobs that is read access to the
caller's repository they do not otherwise need; they run only lines of the
workflow file, GitHub's own actions and the toolkit's scripts, and none of
them checks the repository out.

| Workflow | Job | Permissions | Runs |
|---|---|---|---|
| `scan.yml` | `baseline` | `actions: read`, `contents: read` | `lib/findings/fetch-baseline.sh` from the pinned commit, `gh`, `jq`, `unzip`; nothing of the caller's repository, no scanner |
| | `scan` | `contents: read` | the scanners (scanner image by digest), `lib/scan`, `lib/findings`, `lib/trufflehog` |
| | `notify` | `contents: read` | `lib/slack/from-findings.sh`, with only the Slack webhook or bot token |
| `security-scan.yml`, `test-reports.yml` | `history` | `actions: read`, `pages: read`, `contents: read` | inline `gh api` in the workflow file (Pages visibility, newest site data) and GitHub's `download-artifact`/`upload-artifact` |
| | `build` | `contents: read` | the scanners, the dashboard build (Node, npm), the site builder (`lib/pages/site-builder.ts`, Node built-ins only) |
| | `deploy` | `pages: write`, `id-token: write`, `contents: read` | GitHub's `deploy-pages`, nothing else |
| | `cleanup` | `actions: write`, `contents: read` | inline `gh api` deleting the site data artifacts this run replaced |
| `secret-scan.yml` | `secret-scan` | `contents: read` | TruffleHog (scanner image), `lib/trufflehog` |
| `manage-artifacts.yml` | `manage-artifacts` (validation, LIST, GET) | `actions: read` | inline `gh api`, `unzip`/`tar` on the artifact GET previews; no checkout |
| | `delete-artifacts` (DELETE) | `actions: write` | inline `gh api`; no checkout |
| | `delete-scan-fetch` / `-edit` / `-replace` | `actions: read` / none / `actions: write` | download; `lib/pages/delete-scan.mjs` from the pinned commit, on the runner's Node; inline `gh api` |
| `clean-artifacts.yml` | `clean-artifacts` | `actions: write` | inline `gh api`; no checkout |

The jobs that hold a write permission or `id-token` run no scanner, none of the
caller's code and none of what was scanned: only lines in the workflow file
and GitHub's own actions, pinned by SHA. The one privileged job that runs a
toolkit script (`baseline`, read-only) runs it from the pinned commit. The
`history`, `deploy` and `cleanup` jobs are repeated in `security-scan.yml` and
`test-reports.yml` rather than shared through a nested reusable workflow,
whose ref resolution GitHub does not document; `check-no-actions.py` fails if
the copies differ.

**Which artifacts are trusted.** Anyone who can run a workflow in the
repository, on any branch, or a fork's pull request where fork workflows run,
can upload an artifact of any name. So the artifacts taken from other runs --
the Pages site data and the findings baseline -- are only those of runs of
this repository on its default branch (`head_branch`, `repository_id` and
`head_repository_id` checked; the baseline also excludes the current run),
started by `push`, `schedule` or `workflow_dispatch` (a `pull_request_target`
or `workflow_run` run reports the default branch while it may run a fork's
code), whose commit is on the default branch (a tag named like the branch
reports the tag's name as `head_branch`; the compare API decides), and that
called the toolkit's own workflow: `scan.yml` for a baseline,
`security-scan.yml` or `test-reports.yml` for site data (the run's
`referenced_workflows`). The artifact listing carries none of this, so each
candidate's run is looked up (at most 20). The baseline is also taken only
from runs of one workflow file, the caller's own unless `baseline-workflow`
names another; the site data from any calling workflow file, since every
workflow that publishes to the site shares one history.
`publish: pages` itself runs on the default branch, from those three events,
only. The site data is restored only if it holds nothing but `data/`, and of
that only the files the site builder writes (the history files, each run's
result JSON, a test report's `coverage/` and `tests/`); anything else under
`data/` is left out, and a history file of another shape stops the restore
(`lib/pages/restore-history.sh`). A test report's `coverage/` and `tests/`
are the caller's own HTML and JavaScript, served from the dashboard's origin
by design, so any file is taken under `data/runs/*/*/coverage/` and
`data/runs/*/*/tests/`; elsewhere under `data/` only the JSON (and
`DEPENDABOT_SUMMARY.md`) the builder writes. What is not checked is which *job* of a
trusted run uploaded an artifact: a step in such a run that runs untrusted
code (a compromised build dependency, say) can still upload one under the
same name. Signing the archive in the build job and verifying the signer on
restore would close that; it is not done. Hand-overs
between the jobs of one run are passed by artifact id, so two calls in one run
cannot take each other's. A baseline should be saved only from push,
schedule and workflow_dispatch runs; one saved from another event is not read. The cleanup jobs delete only
site data older than their own run's, so overlapping runs cannot delete each
other's copy.

**Which code runs.** Every job that runs toolkit code checks it out from
`job.workflow_repository` at `job.workflow_sha`: the commit the caller pinned
in `uses:`, never a branch and never the caller's repository. The toolkit's
workflows call each other only by local path, and nothing refers to
`Avarko/gh-security-toolkit` by name (`check-no-actions.py`), so pinning a
release by commit pins all of the toolkit's own code that runs. Not pinned by
it: what is fetched at run time, such as Node and npm packages for the
dashboard build and the vulnerability databases. The site builder and the
scan deletion use nothing fetched: Node's built-in modules only. (They were
Java up to v3.0.0, run by JBang, which fetched Gson from Maven Central at run
time; their Node ports write the same bytes, see `test/pages/`.)

**What the caller should still do.** Make the default `GITHUB_TOKEN`
read-only; give the calling job no more than the workflow's header lists; and
scope cloud OIDC trust to an environment (`repo:<owner>/<repo>:environment:<name>`,
with required reviewers) or to `job_workflow_ref`, not `repo:<owner>/<repo>:*`,
which any job on any branch can satisfy.

---

## 2. Trust boundaries

```
 developer machine / CI runner
   |
   |  (1) make include: HTTPS fetch of Makefile.scanners, pinned by GHST_REF
   v
 Makefile.scanners
   |
   |  (2) docker pull ghcr.io/avarko/gh-security-toolkit@sha256:... (image.ref)
   |      -- image contents verified at BUILD time; the digest is the one a
   |         release pull request put in image.ref, for scanx and CI alike
   v
 scanner container  (non-root uid 10001, --network=none)
   |
   |  (3) trivy-db-helper: crane pull of the vulnerability database
   |      -- cosign-verified against the publishing workflow identity
   v
 scan results
   |
   |  (4) published to GitHub Pages / S3 as static JSON
   v
 dashboard (static SPA, validates what it reads with Zod)
```

Boundaries (2) and (3) authenticate the publisher. For (2) that rests on
image.ref: a digest only a pull request to main can change. scanx used to
run the mutable `:main` tag instead, which a dispatch of the image build
could move; it runs image.ref's digest now. The build refuses shared tags from
a branch other than main, but a branch dispatch runs that branch's copy of the
workflow, so that check stops mistakes rather than a writer. The deprecated Makefile include
still pulls by tag. main itself takes a
change with no approving review today, so the anchor is as strong as the
repository's branch rules. Boundary (1) does not: it is
trust-on-first-use over HTTPS, pinned by ref, and there is no anchor available
before the toolkit is bootstrapped (F-5).

scanx's own code, which runs on the host and not in the container, follows
releases rather than main: each check moves its clone to the `vX.Y.Z` tag
furthest along main (not the highest version, which anyone who can create a
tag could choose), and only forward. For scanx the tag is the release: a change
reaches the machines that run it when a repository admin pushes the `v3.x.y`
tag, not when it is merged. Only admins can create a `v*` tag (the "Only
admins create release tags" ruleset). The release workflow asks for the tag
once its tests have passed on that commit (Releasing), but nothing forces an
admin to wait for it, and the approval in the `release` environment comes
after the tag: it guards the GitHub release and the image's tag, not scanx.
Dependabot reads tags too, so it can propose the version to callers before
the approval; that change waits for the caller's merge.
The gate for scanx is therefore the admin role;
a writer who can merge to main cannot publish a release by tagging. A clone
still on the `main` branch with no qualifying release to move to (before the
first one, or if every one were deleted) follows main's tip; a clone already
on a release stays there, and the 14-day floor refuses scans once no check
has confirmed it is the newest release.

On a pull request, the scanned code and the configuration that judges it
come from the same untrusted change. `scan.yml` and `security-scan.yml`
therefore read the scanner configuration (`trivy.yaml`, `trivy-secret.yaml`, ignore files,
`.semgrep.yaml`, `.gh-security-toolkit/config.yaml`) from the base commit and
report what the pull request changes in it (`lib/scan/pr-config.sh`). Files
those configurations name, inline suppressions and files from an
`fs-artifact` are not covered, a configuration reached through a symlink
fails the run, and the pull request's copy of the calling
workflow can still drop the gate: the defence against that is review of
`.github/`, not this toolkit.

Boundary (4) is defended in the client, and a client is not where isolation can be enforced -- per-tenant
hosting is (F-7).

---

## 3. What the design gets right

These are deliberate and worth preserving.

**Scans do not touch the network.** Every scan target runs with
`--network=none`. Only `sec/db/update` reaches out, and only for database
updates. A scanned repository cannot exfiltrate through the scanner.

**The image build verifies everything it bundles.** Binaries are downloaded in
CI and checked before they are copied in: cosign signature verification for
cosign itself and Trivy. crane is built from its release tag with the newest
Go 1.27.x setup-go resolves, its module and dependencies checked against sum.golang.org, so it
carries Go's current security fixes rather than the toolchain upstream
released with; its image label names that Go. The image is published with
SLSA3 provenance and an attested SBOM. Tool versions come from build args, so
a build takes pinned versions rather than "whatever was latest"; crane's
bytes follow the Go patch release it was built with.

**The container is not root, and carries little besides the scanners.**
`USER ghst` (uid 10001). The OS layer is built by apko from Wolfi packages
pinned in `cli/apko.lock.json`: glibc, git, tar, gzip, CA certificates and a
bare `/bin/sh` (dash, which git needs), with no package manager, busybox or
coreutils. The
databases are mounted read-only with a tmpfs for Trivy's scratch state, so a
scan cannot corrupt the cache it reads.

**The database is signed, and verified before it is used.** Publishing signs
each artifact and the manifest with cosign keyless; the client verifies against
the publishing workflow's identity, by digest, before unpacking. Verification
runs during an update, the one moment a client is online by design.

**Stale data fails rather than passes.** `__GHST_DB_MAX_AGE_DAYS` refuses to
scan against a database older than 14 days, on the reasoning that stale
vulnerability data reports "clean" for everything published since.
`__GHST_MAX_STALE_DAYS` applies the same rule to the two things that decide
what a scan even runs: the scanner image and `Makefile.scanners` itself. Both
normally update on their own -- the image by pull, the Makefile by marking
itself out of date so Make re-fetches it through the consumer's own include
rule -- so the refusal is the backstop for a machine where that has not
happened for a fortnight, not the mechanism. `GHST_OFFLINE=1` disables all
three, which is what an air-gapped machine is supposed to set. A host that
cannot run the Makefile comparison at all -- no `cmp`, no `curl` -- is exempt
from that half rather than refused by it: being unable to ask is not the same
as asking and getting no answer, and only the second is the developer's to
fix.

**Third-party actions carrying real risk are SHA-pinned.**
`aquasecurity/trivy-action` and `yogeshlonkar/trivy-cache-action` are pinned to
commit SHAs, each with a comment naming the release, which
`scripts/check-action-pins.py` resolves against the tag on every run.

**A pin is worth only what the pinned code does.** `jbangdev/setup-jbang` used
to be on that list and is now gone from the repository. It was pinned to a SHA
and the pin was honest, but the commit it named held one instruction --
`curl -Ls https://sh.jbang.dev | bash -s - app setup` -- so what forty
characters bought was the shape of a download and not its contents: an
unpinned script, from a host that is not github.com, installing an unpinned
version, on the consumer's runner and inside their token's reach.
`scripts/install-jbang.sh` replaced it with a named jbang release fetched from
GitHub and checked against a sha256 recorded here, failing closed on a
mismatch; after v3.0.0 the Java it ran was ported to Node and jbang went too.
Reviewing pins by checking that a SHA is present would never have
found this; reading the action did.

**The same thing was true of Semgrep, spelled in Python.**
`actions/scanner/semgrep` ran `pip3 install semgrep`, with no version, on the
consumer's runner and inside the same token's reach — resolved from PyPI at the
moment of the run. It is pinned to an exact version now, and the scanner image
carries that same version, installed from `cli/semgrep/requirements.txt`: every
Python package Semgrep needs, each with the hashes of its wheels, wheels only, so
nothing from PyPI runs at install time. CI runs it from the image too since v3,
so the CI action and its pip install are gone.
`scripts/check-semgrep-config.py` fails the build if the two versions drift, and
also if the rulesets they run drift, which they already had: eight locally
against six in CI. That action also used to write its own `.semgrepignore` into
the repository being scanned, overwriting whatever the project had there —
documented elsewhere in this repository as a supported way to configure a scan.
It does not any more; Semgrep already skips `node_modules` and the rest without
being told.

Semgrep's rulesets remain the one thing here that is fetched over the network
during a scan rather than before it, and cannot be pinned: a `p/` ruleset is
whatever the registry serves that day. Scans are therefore not reproducible
across time, and `GHST_OFFLINE=1` skips Semgrep rather than pretending
otherwise.

**The safe input idiom exists and is used at the entry point.**
The workflows pass every value through `env:` and the scripts in `lib/` read
them as environment variables. No expression is interpolated into a shell
script (`check-no-expressions-in-run.py`).

**The dashboard validates what it renders.** Scan history is parsed with Zod
schemas rather than trusted, and a tenant's data root is resolved through a
registry lookup (`findTenantByUrlPath`), not by interpolating the URL segment
into a path.

---

## 4. Findings

From an audit on 2026-08-29 covering the actions, workflows, shell scripts,
Makefile, image, database pipeline and dashboard.

All nine are fixed, except the part of F-8 that only a rebuild can fix. Each
entry keeps its original description, because what was wrong is the useful
part to remember, and records what was done. The paths are those of the time:
the composite actions under `actions/` named here were removed in v3, their
scripts moved to `lib/`.

### F-1 (critical) -- Expression injection into `eval` in the TruffleHog scanner

`actions/scanner/trufflehog/action.yml` interpolates `inputs.base`,
`inputs.head` and `inputs.extra_args` into the shell script text, concatenates
them into `CMD`, and runs `eval "$CMD"`.

Two stages compound. GitHub substitutes `${{ inputs.head }}` into the script
before bash parses it, so a value containing a quote escapes the assignment;
and whatever survives into `CMD` is then re-parsed by `eval`.

The action's own input description invites the dangerous value: *"Base
commit/branch to scan from (e.g., 'main' or commit SHA)"*, and the README shows
`base: origin/main` / `head: origin/develop`. A consumer scanning pull requests
will reasonably pass `head: ${{ github.head_ref }}` -- and on a fork pull
request the branch name is chosen by the attacker. Git permits characters that
are shell metacharacters.

Result: arbitrary command execution on the consumer's runner with the
consumer's `GITHUB_TOKEN`.

**Fixed.** The values pass through `env:`. The command is an array executed
directly, and `extra_args` is split with `read -a`, so its words can only ever
be arguments. Verified with `main; touch FILE`, `$(touch FILE)` and a backtick
form: all three arrive as inert argument text.

### F-2 (high) -- The input-validation action is itself an injection point

`actions/validation/artifact-name/action.yml` opens with:

```bash
ARTIFACT_NAME="${{ inputs.artifact_name }}"
```

and then checks length and character set. The check cannot help: substitution
happens before bash parses the line, so an input of `"; <command>; echo "` runs
`<command>` at assignment time. Verified by reproducing the generated script --
the injected command executes and *then* validation reports "invalid
characters" and exits 1, having already run it.

This one matters beyond its own blast radius, because it is the action a
consumer reaches for when they want an untrusted name made safe.

**Fixed.** The value arrives in `env:` and the checks run against
`"$ARTIFACT_NAME"`, the shape `validate-channel.sh` already used.

### F-3 (high) -- The same unsafe idiom across fifty-three call sites

`VAR="${{ inputs.x }}"` inside `run:` appears throughout
`actions/cleanup/github-release`, `actions/notify/slack`,
`actions/scanner/semgrep`, `actions/scanner/trufflehog`,
`actions/scanner/dependabot`, `actions/summarizer`,
`actions/publisher/github-release` and the `manage-artifacts` and
`publish-dashboard` workflows.

Fifty-three assignments of this shape: 31 take a consumer-supplied `inputs.*`
value directly, 13 take a `steps.*.outputs.*` value that in several cases
derives from one. Severity varies with how plausible an untrusted value is for
each input, but the fix is uniform and mechanical, and the codebase already
contains the pattern to copy.

**Fixed.** Zero expressions remain in any `run:` body.
`scripts/check-no-expressions-in-run.py` holds the line and runs in CI. Where a
built-in variable already carried the value -- `GITHUB_ACTION_PATH`,
`GITHUB_REPOSITORY`, `RUNNER_TEMP` -- that is used instead of a new one.

Seven needed more than a substitution, because a single-quoted expression
cannot become `"$VAR"`: two jq filters that had the channel name in the program
text now pass `--arg`, and three `echo '<expression>'` writes of JSON became
`printf '%s'` of an environment value.

### F-4 (high) -- The vulnerability database is not signature-verified

`trivy-db-helper` resolves `ghcr.io/avarko/trivy-incremental-dbs:<tag>` to a
manifest and pulls the layer by digest. Content addressing gives integrity
relative to that manifest, but nothing establishes that the manifest came from
the legitimate publisher, and the `Checksum` recorded at publish time is never
checked on the client.

Anyone who can push to that registry can replace the database every scan
downstream relies on, and the failure is silent: scans report clean.

This is the sharpest asymmetry in the design -- the image goes to considerable
lengths to verify the binaries it bundles, using cosign, which it also ships,
while the data that determines every result is taken on trust.

**Fixed** in `trivy-incremental-dbs`. Artifacts and the manifest are signed
with cosign's keyless flow, so the signature carries the publishing workflow's
identity and there is no key to protect. The client verifies before unpacking,
against the manifest digest rather than the tag it was reached through, since a
tag can move between the two calls.

Enforced unless `GHST_DB_REQUIRE_SIGNATURE` is exactly `0` -- a typo in that
variable enforces rather than disables. **Sequencing matters:** artifacts
published before this carry no signature, so sign the current base and deltas
before rolling the verifying client out.

### F-5 (medium) -- Bootstrap fetches and executes make code with no verification

The consumer-side `Makefile` includes:

```make
[ -f $$__GHST_FILE ] || curl -fsSL ".../main/Makefile.scanners" -o $$__GHST_FILE
```

Fetched over HTTPS from a mutable branch, with no signature or checksum, and
executed as make code on the developer's machine. It is also cached
permanently: the `[ -f ]` guard means the copy is never refreshed, so a
developer keeps running whatever was fetched the first time. That has already
caused a concrete problem -- a stale vendored copy predating the current
scanner targets -- and it means a security fix to `Makefile.scanners` does not
reach existing checkouts at all.

**Fixed.** `GHST_REF` pins what is fetched and `.gh-security-toolkit/REF`
records it, so changing the pin refreshes the copy instead of leaving a
first-fetch artifact in place forever.

This remains trust-on-first-use over HTTPS. Verifying a signature over this
file needs a trust anchor the consumer holds before the toolkit is
bootstrapped, and the only one available is the checkout itself; the comment in
the Makefile says so rather than implying more.

### F-6 (medium) -- Internal action references float on `@main`

Ten `uses:` references point at `Avarko/gh-security-toolkit/...@main`, as does
the documented consumer usage. There is no version boundary between a commit
landing on main and every consumer executing it, so a mistake or a compromise
propagates immediately and unreviewably. `anchore/sbom-action@v0` floats on a
major version for the same reason.

**Fixed, twice.** The references were first pinned to the major tag, `@v1`
and then `@v2`. That gave a version boundary but not one a caller could hold:
a workflow that pinned `security-scan` to a commit still ran whatever `v2`
pointed at underneath it, a moved `v2` reached everyone on the next run, and
an organization that requires actions pinned by SHA refuses a composite action
whose nested `uses:` names a tag. `@v1` also showed what a hand-moved tag
becomes: by November 2026 it was 114 commits behind main, and every consumer
-- `@main` ones too, through these references -- ran Trivy 0.69.3 from it.

From the first release after v2.2.1, internal references name one commit by its
full SHA: the commit on main a release is prepared from (§6), which carries the
same actions as the release. The actions they name call no sibling of their own
-- the Pages publisher builds the dashboard itself, and the Releases publisher
runs the cleanup action's script rather than the action -- so a caller who pins
a release by commit has pinned all of the toolkit's own code that runs (not what
is fetched at run time, such as Node, npm packages, JBang dependencies or the
vulnerability databases).
**Superseded in v3.** There are no internal action references left: the
toolkit is reusable workflows only, which call each other by local path and
check out their scripts at `job.workflow_sha`, the commit the caller pinned
(see Trust model). `scripts/check-internal-action-refs.py` went with them;
`scripts/check-no-actions.py` refuses any reference to the toolkit by name.

### F-7 (medium) -- Dashboard route parameters are interpolated into fetch paths

`ChannelScanRunDetailRoute` builds `${dataRoot}/runs/${channel}/${timestamp}`
from URL parameters without validating them, although `channelSchema` exists
and is applied to the same field elsewhere. Percent-encoded traversal in the
URL redirects the fetch within the origin. In multi-tenant deployments that
share an origin this reaches across the tenant separation the route structure
implies.

The wider point: the dashboard is a static SPA, so tenant isolation cannot be
enforced in it. Anything served from one origin is readable by anyone who can
read that origin, whatever the routes suggest. Isolation has to come from the
hosting layer -- separate buckets or sites per tenant, which
`getDataRootForTenant` already supports.

**Fixed.** Both schemas moved to `dashboard/src/lib/scanIdentifiers.ts` --
each model file had carried a copy -- and the route validates the pair before
building the path.

The wider point stands and is not something code here can fix: tenant isolation
has to come from the hosting layer, separate buckets or sites per tenant, which
`getDataRootForTenant` already supports.

### F-8 (medium) -- Scanner image is behind on patches

Scanned with itself on 2026-08-29 (`make sec/scan/trivy/img`, Trivy 0.74.0):
**0 critical, 31 high, 4 medium**, against an image built 2026-08-18.

| Component | Highs | Cause |
|---|---|---|
| `cosign` | 13 | Go stdlib, `golang.org/x/mod`, `x/text`, `grpc` |
| `crane` | 8 | Go stdlib (built with Go 1.26.5) |
| `trivy-db-helper` | 7 | Go stdlib (built with Go 1.25.12) |
| Wolfi base | 3 | `busybox`, `libcrypto3`, `libssl3` |

Every one has a fixed version available. The Go stdlib CVEs dominate and share
one remedy: rebuild with Go 1.26.6 or 1.25.13. The base packages are fixed by
regenerating `cli/apko.lock.json` (`make image/lock`) and rebuilding.

Update 2026-11-08: with the OS layer moved to apko the base finding count is
zero. Scanned with Trivy v0.75.0, the image published 2026-10-12 had 5 critical
and 6 high in its Wolfi packages; the same binaries on the apko layer have none,
with Trivy recognising the OS as Wolfi and evaluating its package list. The Go
binaries' findings are unchanged and move only with their pins.

None is remotely reachable in the way the toolkit uses these tools -- scans run
with `--network=none` -- but a security image carrying 31 unpatched highs is
not defensible to the people being asked to act on its output.

**Open, and only a rebuild closes it.** The versions come from CI build args
and upstream releases, so there is nothing in the repository to change:
`.mise.toml` already floats the helper's Go on `1.25`, which now resolves past
the fixed patch. The `trivy-db-helper` in the image also predates
`helper-v1.0.5`, so the rebuild is due on functional grounds too.

What is fixed is that this stops depending on someone noticing: `self-checks`
scans the published image weekly with Trivy directly -- not through the toolkit
image, so a vulnerability there cannot suppress its own report -- and fails on
a fixable high.

### F-9 (low) -- A comment contradicts the code it documents

`sec/scan/trivy/img` prints "network isolation disabled for this scan" while
the command it runs passes `--network=none`. The scan is isolated; the message
says otherwise. Docker socket access is genuinely required for this target, and
that is worth saying plainly -- the socket is root-equivalent on the host, and
this is the one command that mounts it.

**Fixed.** The message now says what is true: this is the one target that
mounts the Docker socket, that is root-equivalent access to the host, and the
scan itself still runs with `--network=none`.

**Since removed altogether.** The target no longer mounts the socket: the host
exports the image with `docker save` and Trivy scans that file with
`trivy image --input`, the same findings without access to the Docker daemon.
Every scanner container also runs `--read-only`, with `/tmp` as a tmpfs
(for TruffleHog an anonymous volume removed with the container, so a large
commit does not need the Docker VM's memory), `--cap-drop=ALL` and
`--security-opt=no-new-privileges`.

---

## 5. Checks that hold this in place

Running in `self-checks.yml`, because every finding above was invisible while
it existed -- a workflow that interpolates an input works perfectly for every
value except the one that matters.

| Check | Guards |
|---|---|
| `scripts/check-no-expressions-in-run.py` | F-1, F-2, F-3 -- zero expressions in any `run:` body |
| `scripts/check-no-actions.py` | Trust model -- no `action.yml`, no reference to the toolkit by name, `permissions: {}` at the top of every reusable workflow and permissions on every job, the shared Pages jobs identical |
| `scripts/check-action-pins.py` | Every third-party `uses:` pinned by SHA, its comment matching the tag |
| `shellcheck` on `lib/**` | The code the workflows' jobs run |
| Workflow YAML parse | A malformed workflow fails at use, in a consumer's pipeline |
| Dashboard typecheck and tests | F-7 and the schema work it rests on |
| `npm audit --omit=dev --audit-level=high` | Dependencies of the code that renders other people's scan results |
| Weekly scan of the published image | F-8 -- staleness surfaces on a schedule, not when noticed |

## 6. Releasing

### What callers pin

Pin by commit, with the release after it:

```yaml
uses: Avarko/gh-security-toolkit/.github/workflows/scan.yml@935790fc8cf164b660440a005e34a1b99de14be8  # v3.0.1
```

Dependabot's `github-actions` ecosystem reads the comment and proposes each
new release as a pull request, so a release reaches a caller only when the
caller merges it, and what changed is a diff they can read first. A tag is
a pointer someone can move: whoever takes over an account or token that can
push to this repository could repoint `v3`, and everyone on `@v3` would run it
the next time, unasked and unseen. The caller's pull request is the one review
that a compromise here cannot skip. `@main` is not a release at all: every
merge reaches its callers on their next run.

Tags are guarded by three rulesets. "Only admins create release tags":
only repository admins create a `v*` tag, a version or a major tag. "Protect
release tags": no one moves or deletes a `v*.*.*` tag, admins included; the
repository also has immutable releases on, which locks a published release's
tag. "Protect tags": every other tag, `v3` among them, is moved or deleted
only by admins. `v3` is kept for callers that want every release as it comes.
GitHub accepts no workflow token as a bypass of a ruleset, so `release.yml`
neither creates the version tag nor moves `v3`; it prints the commands for an
admin to run.

Pinning by commit holds everything of the toolkit that runs: the workflow
file is that commit's, and every job checks the scripts out at
`job.workflow_sha`, the same commit (Trust model). The scanner image is the
digest that commit's `image.ref` names.

v2 (composite actions) is deprecated for the reasons in the Trust model and
frozen: no further releases. `v1` is frozen too.

### Making a release

A release is five steps, each of which someone decides:

1. **A release pull request**, from main as it is, sets `image.ref` (at the
   repository root) to the digest of a scanner image built from main and
   tried by hand, with scanx and with the workflows. The pull request changes
   nothing else that runs. `.github/workflows/test-workflows.yml` calls each
   workflow as a caller would against a project with known findings, on both
   architectures, so a scan that silently reads nothing fails there;
   `test-findings.yml` tests the findings, baseline, TruffleHog and Slack
   scripts.
2. **`[Internal] Release workflows`** (`release.yml`), dispatched from main
   with the version. It checks the version, then runs `test-workflows.yml` and
   `test-findings.yml` on that commit, and stops at "Check the version tag".
3. **The `v3.x.y` git tag**, created by a repository admin with the commands
   in the run's summary, on the commit the tests passed on, and pushed on its
   own. No workflow token can create it: the ruleset lets only admins through.
   Do not tag before the run: the tag can never be moved or deleted, scanx
   follows it at once, and if main moves before the run is dispatched, the run
   is on another commit and that version number is lost.

   Then **Re-run failed jobs** on the same run (GitHub allows it for 30 days
   after the run; do not tag for an older one), and approve it in the
   `release` environment (required reviewers, `main` only; GitHub creates an
   environment that does not exist yet with no protection, so it is set up
   before the first run). The release job checks that the tag names this
   commit, that there is nothing to call but the workflows
   (`check-no-actions.py`), that the image's provenance and SBOM were signed
   by this repository's build workflow from main, and that the image was built
   from main's history. It then tags the image `v3.x.y` in GHCR (which the
   GHCR cleanup keeps) and creates a GitHub release naming the commit to pin,
   the image and the tool versions.
4. **Moving `v3`**, by a repository admin, with the commands the workflow
   prints in its summary.
5. **A documentation pull request** pointing the examples at the release:
   `python3 scripts/update-doc-pins.py 3.x.y`. It rewrites every example
   pinned by commit, and every "`<release commit>`" placeholder an example of
   something not yet released was written with, to the new release's commit,
   which only exists once it is tagged. Examples otherwise go on naming an
   older release, and new callers copy it. Run it on a new branch, review the
   diff, and commit and merge it like any other change, through a pull
   request. The workflow's summary says the same.

A bad release is followed by the next patch release, or `v3` is moved back to
the previous one. Within v3, inputs, outputs, artifact and report file names
and the manifest's and `findings.json`'s fields are only added to. Anything a
reader could break on -- a tool's own report format included -- is v4, and
`v3` stays where it is.

## 7. Standing expectations

- The image is rebuilt on a schedule, not when someone notices. Its own scan is
  part of the release, and 31 highs should have failed something.
- New shell in a workflow or in `lib/` takes its values from `env:`. No
  expression belongs inside a `run:` body.
- A job that can write, deploy or mint an OIDC token runs no scanner and none
  of the caller's code.
- Anything fetched at run time is verified against a publisher, not merely
  transported over TLS.
- Tenant isolation is a hosting decision. The dashboard can present a boundary;
  it cannot enforce one.
