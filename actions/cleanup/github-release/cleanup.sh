#!/usr/bin/env bash
# Deletes a channel's old GitHub releases by count and age. Run by
# actions/cleanup/github-release and, from the same release of this
# repository, by actions/publisher/github-release: a script both run, rather
# than one action calling the other, so that the publisher needs no
# reference to a sibling action (SECURITY.md, F-6).
#
# Environment: GH_TOKEN, GITHUB_REPOSITORY, INPUT_CHANNEL, INPUT_EXCLUDE_TAG,
# INPUT_RETENTION_DAYS, INPUT_RETENTION_KEEP.
set -euo pipefail
channel="${INPUT_CHANNEL}"
keep="${INPUT_RETENTION_KEEP}"
days="${INPUT_RETENTION_DAYS}"
exclude="${INPUT_EXCLUDE_TAG}"

echo "🧹 Cleanup channel='${channel}' keep=${keep} days=${days}"
[ -n "$exclude" ] && echo "   Excluding tag: ${exclude}"

# Skip if no retention policies
if [ "$keep" = "0" ] && [ "$days" = "0" ]; then
  echo "⏭️  No retention policies configured, skipping cleanup"
  exit 0
fi

# Every release, not only the newest 200: past that, older releases
# were never seen and so never removed.
echo "📋 Fetching releases..."
releases_json=$(gh api --paginate "repos/${GITHUB_REPOSITORY}/releases?per_page=100" \
  --jq '.[] | {tagName: .tag_name, name: .name, createdAt: .created_at}' | jq -s '.')

# By tag, and by the whole tag: the channel, a dash, then a run stamp
# and nothing else. A prefix alone took "nightly-master" releases for
# "nightly" ones, counted them against its keep limit and deleted
# them. The same rule actions/findings uses to find a channel's last
# scan. findings spells the digits out for old mawk, which has no
# {n}; jq's regex here has it.
echo "🔍 Filtering releases tagged ${channel}-<run stamp>"
filtered=$(echo "$releases_json" | jq --arg p "${channel}-" '[.[]
  | select((.tagName | startswith($p))
           and (.tagName[($p | length):] | test("^([0-9]{8}T[0-9]{6}Z|[0-9]+-[0-9]+)$")))]')

count=$(echo "$filtered" | jq 'length')
echo "   Found ${count} releases in channel"
# Left alone: other channels' releases (a run stamp after a longer
# name, nightly-master-<stamp> for nightly), which is what this
# filter is for and only logged; and tags with no run stamp at all.
# Those warn: a caller whose own tags have some other shape would
# otherwise see its releases pile up unnoticed.
left=$(echo "$releases_json" | jq --arg p "${channel}-" '[.[]
  | select(.tagName | startswith($p)) | .tagName[($p | length):]
  | select(test("^([0-9]{8}T[0-9]{6}Z|[0-9]+-[0-9]+)$") | not)]')
nested=$(echo "$left" | jq '[.[] | select(test("-([0-9]{8}T[0-9]{6}Z|[0-9]+-[0-9]+)$"))] | length')
unknown=$(( $(echo "$left" | jq 'length') - nested ))
if [ "$nested" -gt 0 ]; then
  echo "   Left alone: ${nested} release(s) of other channels named ${channel}-*"
fi
if [ "$unknown" -gt 0 ]; then
  echo "::warning::cleanup left alone ${unknown} release(s) tagged ${channel}-* without a run stamp (YYYYMMDDTHHMMSSZ or <run id>-<run attempt>); retention never prunes them"
fi

if [ "$count" = "0" ]; then
  echo "✅ No releases to clean up"
  exit 0
fi

# Sort by creation time (newest first)
sorted=$(echo "$filtered" | jq 'sort_by(.createdAt) | reverse')

# Calculate current timestamp
now_s=$(date -u +%s)

# Process releases
deleted=0
kept=0

echo "$sorted" | jq -c '.[]' | {
  index=0
  while IFS= read -r rel; do
    tag=$(echo "$rel" | jq -r '.tagName')
    created=$(echo "$rel" | jq -r '.createdAt')

    # Skip excluded tag
    if [ -n "$exclude" ] && [ "$tag" = "$exclude" ]; then
      echo "⏭️  Skipping excluded tag: ${tag}"
      continue
    fi

    # Parse creation timestamp
    created_s=$(date -u -d "$created" +%s 2>/dev/null || date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$created" +%s)
    age_days=$(( (now_s - created_s) / 86400 ))

    delete_reason=""

    # Check if exceeds count limit
    if [ "$keep" != "0" ] && [ $index -ge "$keep" ]; then
      delete_reason="exceeds keep limit (position $index >= $keep)"
    fi

    # Check if exceeds age limit
    if [ -z "$delete_reason" ] && [ "$days" != "0" ] && [ $age_days -gt "$days" ]; then
      delete_reason="older than ${days} day(s) (age=${age_days}d)"
    fi

    # Delete or keep
    if [ -n "$delete_reason" ]; then
      echo "🗑️  Deleting: ${tag} -> ${delete_reason}"

      # Delete release (this also deletes the tag on GitHub)
      if gh release delete "$tag" --repo "$GITHUB_REPOSITORY" -y --cleanup-tag 2>/dev/null; then
        echo "   ✅ Deleted release and tag"
      else
        echo "   ⚠️  Failed to delete release"
      fi

      deleted=$((deleted + 1))
    else
      echo "✅ Keeping: ${tag} (age=${age_days}d, position=$index)"
      kept=$((kept + 1))
    fi

    index=$((index + 1))
  done

  echo ""
  echo "📊 Cleanup summary:"
  echo "   • Kept: ${kept}"
  echo "   • Deleted: ${deleted}"
}
