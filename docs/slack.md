# Slack notifications: `scan.yml`'s notify job

`scan.yml` sends a Slack message when a scan has **new** findings at the
`notify-on` threshold, compared finding by finding with the channel's
previous scan -- so one CVE fixed and another introduced in the same run is
still reported. The previous scan is the channel's newest
`security-findings-<channel>` artifact (see `save-baseline` in the
[README](../README.md#scanyml-scan-compare-gate-notify)).

The message is sent from a job of its own, `notify`, with no GitHub
permission but `contents: read` (which GitHub's egress firewall needs to read
its policy) and only the Slack secret: the webhook or bot token is
never in the job that runs the scanners, and the scanners never see it. The
script (`lib/slack/from-findings.sh`) is checked out at `job.workflow_sha`.
Without a Slack secret the job does nothing.

## Usage

```yaml
jobs:
  scan:
    uses: Avarko/gh-security-toolkit/.github/workflows/scan.yml@02b0b5de3c0218b72287c31a2a682c5527ba78b6  # v3.0.2
    permissions:
      contents: read
      actions: read
    with:
      channel: nightly-master
      save-baseline: ${{ github.event_name == 'push' || github.event_name == 'schedule' }}
      notify-on: high_and_critical
    secrets:
      slack-webhook-url: ${{ secrets.SLACK_WEBHOOK_URL }}
```

With a bot token instead of a webhook:

```yaml
    with:
      channel: nightly-master
      slack-channel: '#security-alerts'
    secrets:
      slack-bot-token: ${{ secrets.SLACK_BOT_TOKEN }}
```

Pass the secret by name. **Never `secrets: inherit`**: it would hand every
secret of the calling repository to the workflow.

The first scan of a channel sets the baseline and sends nothing.

## `notify-on`

| Value | Notifies on new findings at |
|---|---|
| `critical_only` (default) | CRITICAL |
| `high_and_critical` | HIGH or CRITICAL |
| `all` | any severity |

## The message

A heading with the number of new findings, the repository and branch; up to
15 findings with severity, ID, package and version, target and the fixed
version when there is one; the new and fixed counts per severity since the
previous scan; a link to the run. File names and titles come from the scanned
repository, so they are escaped: a crafted name cannot add links, mentions or
formatting.

## Setup

### Option 1: Slack incoming webhook (recommended)

1. Go to https://api.slack.com/apps
2. Create new app → From scratch
3. Enable "Incoming Webhooks"
4. Add webhook to workspace and select channel
5. Copy webhook URL
6. Add to GitHub Secrets, e.g. as `SLACK_WEBHOOK_URL`

### Option 2: Slack bot token

1. Go to https://api.slack.com/apps
2. Create new app → From scratch
3. Add bot token scope `chat:write`
4. Install app to workspace and invite it to the channel
5. Copy bot token (starts with `xoxb-`)
6. Add to GitHub Secrets, e.g. as `SLACK_BOT_TOKEN`

## No notification sent

- First scan of the channel, or the baseline expired: nothing to compare with.
- No new findings at the `notify-on` threshold (fixed findings do not notify).
- No Slack secret passed to the workflow (the notify job says so in its log).
- The scan job did not produce results (the notify job is skipped).

## From v2 (`actions/notify/slack`)

The `findings:` mode is now built into `scan.yml`: `notify_on` is `notify-on`,
`slack_webhook_url` and `slack_bot_token` are secrets of the workflow,
`slack_channel` is `slack-channel`. The mode that compared severity counts in
the Pages scan history is removed.
