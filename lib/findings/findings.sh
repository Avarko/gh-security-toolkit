#!/usr/bin/env bash
#
# Normalises the reports in a scan output directory (lib/scan/scan.sh, plus an
# optional trufflehog.json) into one findings.json, and, given the previous
# run's findings.json, says which findings are new and which were fixed.
#
# A finding's identity is what it is and where, not how many there are:
#   vuln     scanner | target | package | vulnerability ID
#   misconf  config  | file   | check ID
#   secret   scanner | file   | rule/detector
#   sast     semgrep | file   | rule
# Line numbers are left out on purpose: an edit above a finding moves it, and
# a moved finding is not a new one. Comparing counts instead, as the Pages
# Slack notifier does, misses one fixed and one introduced in the same run.
#
# Only scanners that completed are read and compared. A scanner that failed
# or was skipped reports nothing (or a partial report), which read as a
# result would turn all its previous findings into "fixed" and, next time,
# into "new". Instead the previous findings of a scanner that failed are
# carried forward as its baseline ("carried" in findings.json), so when it
# completes again, what appeared meanwhile is new. A skipped scanner was not
# asked for, and its baseline is dropped. A scanner with no baseline (newly
# enabled, or the channel's first scan) sets one and reports nothing as new.
#
# Usage: findings.sh <scan-output-dir> [previous-findings.json]
# Environment: FINDINGS_CHANNEL, recorded in findings.json so the next run
# can tell its channel's releases from another's with a longer name.
# Writes <scan-output-dir>/findings.json and <scan-output-dir>/FINDINGS.md.

set -euo pipefail

dir=${1:?usage: findings.sh <scan-output-dir> [previous-findings.json]}
prev=${2:-}
[ -d "$dir" ] || { echo "no such directory: $dir" >&2; exit 1; }
if [ -n "$prev" ] && ! jq -e '.format_version and (.findings | type == "array")' "$prev" >/dev/null 2>&1; then
	echo "::warning::previous findings '$prev' is not a findings.json; comparing against nothing" >&2
	prev=""
fi

# Each extractor emits one JSON object per finding. Missing reports emit
# nothing; whether a scanner ran at all is the manifest's business, copied in
# below so a reader can tell "no findings" from "did not run".
trivy_vulns() { # $1 = file, $2 = scanner name
	[ -s "$1" ] || return 0
	jq -c --arg sc "$2" '
		.Results[]? | .Target as $t |
		(.Vulnerabilities[]? | {
			kind: "vuln", scanner: $sc, severity: .Severity, target: $t,
			id: .VulnerabilityID, package: .PkgName, installed: .InstalledVersion,
			fixed: (.FixedVersion // ""), title: (.Title // "")
		}),
		(.Secrets[]? | {
			kind: "secret", scanner: $sc, severity: .Severity, target: $t,
			id: .RuleID, title: (.Title // ""), line: .StartLine
		})' "$1"
}
trivy_misconf() {
	[ -s "$1" ] || return 0
	jq -c '
		.Results[]? | .Target as $t |
		.Misconfigurations[]? | select(.Status == "FAIL") | {
			kind: "misconf", scanner: "config", severity: .Severity, target: $t,
			id: .ID, title: (.Title // ""), line: (.CauseMetadata.StartLine // null)
		}' "$1"
}
semgrep() {
	[ -s "$1" ] || return 0
	# Semgrep's severities mapped onto Trivy's scale, so one threshold
	# (e.g. HIGH and above) means the same thing for every scanner.
	jq -c '
		.results[]? | {
			kind: "sast", scanner: "semgrep",
			severity: ({ERROR: "HIGH", WARNING: "MEDIUM", INFO: "LOW"}[.extra.severity] // "UNKNOWN"),
			target: .path, id: .check_id, title: ((.extra.message // "") | .[0:200]), line: .start.line
		}' "$1"
}
trufflehog() {
	[ -s "$1" ] || return 0
	# Every leaked credential is critical: there is no severity to a secret
	# that works, and one that does not is a false positive to mark, not a
	# lower priority to leave.
	jq -c '
		.findings[]? | {
			kind: "secret", scanner: "trufflehog", severity: "CRITICAL", target: .file,
			id: .detector, title: (if .verified then "Verified live credential" else "Potential credential" end),
			line: .line, commit: .commit
		}' "$1"
}

manifest=null
[ -s "$dir/manifest.json" ] && manifest=$(cat "$dir/manifest.json")

# Scanners whose reports count: those the manifest says completed, or, with
# no manifest, every report present. TruffleHog is not in the manifest; its
# action fails rather than write a report when the scan fails.
completed() { # $1 = scanner name in the manifest, $2 = report
	if [ "$manifest" = null ]; then
		[ -s "$2" ]
	else
		[ "$(jq -r --arg s "$1" '.scanners[$s].status // ""' <<<"$manifest")" = ok ]
	fi
}
scanned=()
completed fs "$dir/trivy-fs.json" && scanned+=(fs)
completed image "$dir/trivy-image.json" && scanned+=(image)
completed config "$dir/trivy-config.json" && scanned+=(config)
completed semgrep "$dir/semgrep.json" && scanned+=(semgrep)
[ -s "$dir/trufflehog.json" ] && scanned+=(trufflehog)
in_scanned() { case " ${scanned[*]} " in *" $1 "*) return 0 ;; esac; return 1; }

{
	in_scanned fs && trivy_vulns "$dir/trivy-fs.json" fs
	in_scanned image && trivy_vulns "$dir/trivy-image.json" image
	in_scanned config && trivy_misconf "$dir/trivy-config.json"
	in_scanned semgrep && semgrep "$dir/semgrep.json"
	in_scanned trufflehog && trufflehog "$dir/trufflehog.json"
	true
} | jq -s \
	--argjson manifest "$manifest" \
	--arg channel "${FINDINGS_CHANNEL:-}" \
	--argjson scanned "$(printf '%s\n' "${scanned[@]}" | jq -R . | jq -s -c 'map(select(. != ""))')" \
	--slurpfile prev <(if [ -n "$prev" ]; then cat "$prev"; else echo null; fi) '
	def rank: {CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1}[.] // 0;
	def key: [.kind, .scanner, .target, (.package // ""), .id] | join("|");
	def counts: reduce .[] as $f ({CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0};
		.[($f.severity // "UNKNOWN") | if rank > 0 then . else "UNKNOWN" end] += 1);

	# The same package can be reported once per lockfile line; one identity
	# is one finding.
	(map(. + {key: key}) | unique_by(.key) | sort_by(-(.severity | rank), .key)) as $all |
	($prev[0]) as $p |
	# Scanners the previous findings.json has a baseline for. One without the
	# list (given as previous-findings) is read from its manifest statuses.
	(if $p == null then [] else
		($p.baseline // $p.scanned //
			((($p.scan.scanners // {}) | to_entries | map(select(.value == "ok") | .key))
				+ ($p.findings | map(.scanner)) | unique)) end) as $pbase |
	(if $p == null then [] else $p.findings + ($p.carried // []) end) as $pall |
	($scanned | map(select(. as $s | $pbase | index($s) != null))) as $both |
	# Failed this run, per the manifest: neither ok nor skipped.
	(if $manifest == null then [] else
		$manifest.scanners | to_entries
		| map(select(.value.status != "ok" and .value.status != "skipped") | .key) end
	# TruffleHog is not in the manifest. Its action writes no report when the
	# scan fails, so a report missing after one that was there counts as a
	# failure; a channel that stops running it keeps seeing it listed.
	+ (if ($scanned | index("trufflehog")) == null and ($pbase | index("trufflehog")) != null
		then ["trufflehog"] else [] end)) as $failed |
	($pbase | map(select(. as $s | $failed | index($s) != null))) as $carried_scanners |
	def compared: select(.scanner as $s | $both | index($s) != null);
	(if $p == null then null else ($pall | map(compared | .key)) end) as $prev_keys |
	($all | map(.key)) as $keys |
	{
		format_version: "1",
		generated_at: (now | todate),
		channel: $channel,
		scanned: $scanned,
		baseline: ($scanned + $carried_scanners | unique),
		carried: ($pall | map(select(.scanner as $s | $carried_scanners | index($s) != null))),
		scan: (if $manifest == null then null else {
			commit: $manifest.target.git.commit,
			describe: $manifest.target.git.describe,
			run_url: $manifest.run.url,
			finished_at: $manifest.run.finished_at,
			toolkit_release: $manifest.toolkit.release,
			config_files: $manifest.target.config_files,
			pull_request_config: $manifest.target.pull_request_config,
			scanners: ($manifest.scanners | map_values(.status))
		} end),
		counts: ($all | counts),
		findings: $all,
		comparison: (if $prev_keys == null then null else
			($all | map(compared | select(.key as $k | $prev_keys | index($k) | not))) as $new |
			($pall | map(compared | select(.key as $k | $keys | index($k) | not))) as $fixed |
			{
				compared_scanners: $both,
				not_completed: $failed,
				no_baseline: ($scanned | map(select(. as $s | $both | index($s) == null))),
				previous: ($p.scan // null | if . == null then null else {commit, describe, run_url, finished_at} end),
				new: $new, fixed: $fixed,
				new_counts: ($new | counts), fixed_counts: ($fixed | counts)
			} end)
	}' >"$dir/findings.json"

# A Markdown summary for the job summary and the release body. Every value is
# from scanned content (file names, titles), so table metacharacters are
# escaped; GitHub sanitises HTML in both places, but a | still breaks a table.
jq -r '
	# A newline would end the table row and start an attacker-chosen line;
	# an @ would mention someone in a release body. A zero-width
	# space after it keeps the text and drops the mention.
	def md: tostring | gsub("[[:cntrl:]]"; " ") | gsub("(?<c>[|`<>\\[\\]*_])"; "\\\(.c)") | gsub("@"; "@\u200b");
	# In a code span backslashes show as they are, and a backtick ends it.
	def code: tostring | gsub("[[:cntrl:]`]"; " ") | gsub("@"; "@\u200b");
	def row: "| \(.severity | md) | \(.kind | md) | \(.id | md) | \((.package // "") | md) | \(.target | md) | \((.fixed // "") | md) |";
	def table($rows; $max):
		if ($rows | length) == 0 then "_None._\n" else
		"| Severity | Kind | ID | Package | Where | Fixed in |\n|---|---|---|---|---|---|\n" +
		($rows[:$max] | map(row) | join("\n")) +
		(if ($rows | length) > $max then "\n\n…and \(($rows | length) - $max) more in findings.json." else "" end) + "\n" end;
	def countline: "🔴 CRITICAL \(.CRITICAL) · 🟠 HIGH \(.HIGH) · 🟡 MEDIUM \(.MEDIUM) · 🔵 LOW \(.LOW)";

	"## 🔍 Security scan findings\n",
	(if .scan then
		"Commit `\(.scan.describe // .scan.commit // "?" | code)` · toolkit `\(.scan.toolkit_release // "?" | code)` · scanners: " +
		(.scan.scanners | to_entries | map("\(.key) \(if .value == "ok" then "✅" elif .value == "skipped" then "–" else "❌ \(.value)" end)") | join(", ")) + "\n"
	else "" end),
	(.scan.pull_request_config // null | if . == null then empty
	 elif (.changed | length) > 0 then
		"⚠️ **This pull request changes scanner configuration:** \(.changed | map("`\(code)`") | join(", ")). " +
		(if .from_base then "Scanned with the configuration of the base commit; the change applies once merged.\n"
		 else "Scanned with these changes\(if .note then " (\(.note | md))" else "" end).\n" end)
	 elif .note then "ℹ️ \(.note | md)\n"
	 else empty end),
	"**Total:** \(.counts | countline)\n",
	(if .comparison then
		"### Since the previous scan\n",
		"**New:** \(.comparison.new_counts | countline)  \n**Fixed:** \(.comparison.fixed_counts | countline)\n",
		(if (.comparison.not_completed | length) > 0 then
			"⚠️ Not compared, failed this run: \(.comparison.not_completed | join(", ")). Previous findings, if any, stay the baseline.\n"
		else empty end),
		(if (.comparison.no_baseline | length) > 0 then
			"ℹ️ Not compared, no previous result to compare with: \(.comparison.no_baseline | join(", ")). This run sets the baseline.\n"
		else empty end),
		"#### New HIGH/CRITICAL\n", table([.comparison.new[] | select(.severity == "CRITICAL" or .severity == "HIGH")]; 30)
	else "_No previous scan to compare with._\n" end),
	"### All HIGH/CRITICAL\n", table([.findings[] | select(.severity == "CRITICAL" or .severity == "HIGH")]; 50)
' "$dir/findings.json" >"$dir/FINDINGS.md"

jq -r '"findings: \(.counts | to_entries | map("\(.key)=\(.value)") | join(" "))" +
	(if .comparison then "; new: \(.comparison.new | length), fixed: \(.comparison.fixed | length)" else "" end)' "$dir/findings.json" >&2
