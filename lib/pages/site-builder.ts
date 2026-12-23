// The GitHub Pages site builder: merges the built dashboard into the pages
// root and adds one run's results to data/ (runs/<channel>/<timestamp>/ and
// hist/scan-history.json or hist/test-report-history.json).
//
// Usage: node site-builder.ts <builder-config.json>
//   (lib/pages/create-config.sh writes the configuration; build-site.sh runs
//   both.) Node >= 26 runs this file directly, by type stripping; it needs no
//   packages, only Node's built-in modules.
//
// It replaced a Java (JBang + Gson) builder and writes byte for byte what that
// wrote from the same input, so that existing sites carry on unchanged:
// test/pages/ holds the cases, with the Java version's output as the expected
// result, except that passed misconfiguration checks are not counted (see
// trivyStats). gson-compat.mjs explains which Gson and JDK behaviours that takes.
// Its stdout is the Java version's too; stderr warnings are its own.

import fs from 'node:fs';
import {
  JavaException, STRING, INTEGER, BOOLEAN, reflective, listOf, stringMapOf,
  JSON_OBJECT, fromJson, toJson, readJavaString, writeJavaString, isBlank,
  javaHashOrder, isJsonNull, asObject, asString, memberArray, memberObject,
  elements,
} from './gson-compat.mjs';

export const MAX_HISTORY_ENTRIES = 500;

const out = (line: string) => { process.stdout.write(line + '\n'); };
const err = (line: string) => { process.stderr.write(line + '\n'); };

// ------------------------------------------------------------ java.nio paths

// Path.of(s).toString(): redundant and trailing slashes go, NUL is invalid.
function jpath(s: string | null): string {
  if (s === null) throw new JavaException('NullPointerException', 'path');
  if (s.includes('\0')) throw new JavaException('InvalidPathException', 'Nul character not allowed');
  const collapsed = s.replace(/\/+/g, '/');
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
}

// Path.resolve(other)
function resolve(base: string, other: string): string {
  const o = jpath(other);
  if (o.startsWith('/')) return o;
  if (o === '') return base;
  if (base === '') return o;
  return base === '/' ? '/' + o : base + '/' + o;
}

// Path.getParent(), null for a single relative name.
function parent(p: string): string | null {
  const i = p.lastIndexOf('/');
  if (i < 0) return null;
  if (i === 0) return p === '/' ? null : '/';
  return p.slice(0, i);
}

function statOrNull(p: string, follow: boolean): fs.Stats | null {
  try {
    return (follow ? fs.statSync(p) : fs.lstatSync(p)) as fs.Stats;
  } catch {
    return null;
  }
}

const exists = (p: string) => statOrNull(p, true) !== null; // Files.exists
const isDirectory = (p: string) => statOrNull(p, true)?.isDirectory() === true;
const isRegularFile = (p: string) => statOrNull(p, true)?.isFile() === true;

function io<R>(f: () => R): R {
  try {
    return f();
  } catch (e) {
    if (e instanceof JavaException) throw e;
    throw new JavaException('IOException', (e as Error).message);
  }
}

// Files.createDirectories(p)
function createDirectories(p: string) {
  io(() => fs.mkdirSync(p === '' ? '.' : p, { recursive: true }));
}

// Files.copy(src, dst, REPLACE_EXISTING): follows a link at the source; a
// target that exists is removed first (a directory only if empty); a
// directory source makes an empty directory. New files and directories get
// the source's mode, less the umask, as open(2) and mkdir(2) give them.
function copy(src: string, dst: string) {
  io(() => {
    const s = fs.statSync(src);
    const t = statOrNull(dst, false);
    if (t !== null) {
      if (t.dev === s.dev && t.ino === s.ino) return;
      if (t.isDirectory()) fs.rmdirSync(dst);
      else fs.unlinkSync(dst);
    }
    const mode = s.mode & 0o7777;
    if (s.isDirectory()) {
      fs.mkdirSync(dst, { mode });
      return;
    }
    if (!s.isFile()) throw new JavaException('IOException', `Cannot copy special file ${src}`);
    const data = fs.readFileSync(src);
    const fd = fs.openSync(dst, 'wx', mode);
    try {
      let off = 0;
      while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
    } finally {
      fs.closeSync(fd);
    }
  });
}

// Directory entries in the order the file system returns them (readdir), as
// Java's DirectoryStream does.
function entries(dir: string): string[] {
  return io(() => {
    const d = fs.opendirSync(dir);
    const names: string[] = [];
    try {
      let e;
      while ((e = d.readSync()) !== null) names.push(e.name);
    } finally {
      d.closeSync();
    }
    return names;
  });
}

// Files.walk(start): depth first, links not followed; each path with its
// path relative to start.
function* walk(start: string, rel = ''): Generator<[string, string]> {
  const st = io(() => fs.lstatSync(start));
  yield [start, rel];
  if (st.isDirectory()) {
    for (const name of entries(start)) {
      yield* walk(resolve(start, name), rel === '' ? name : rel + '/' + name);
    }
  }
}

// Files.walkFileTree(source, ...) copying source to target, as
// DataProcessor.copyDirectory did: directories are created, everything else
// is copied with Files.copy (which follows links).
function copyDirectory(source: string, target: string, rel = '') {
  const here = rel === '' ? source : resolve(source, rel);
  const there = rel === '' ? target : resolve(target, rel);
  const st = io(() => fs.lstatSync(here));
  if (st.isDirectory()) {
    const names = entries(here);
    createDirectories(there);
    for (const name of names) copyDirectory(source, target, rel === '' ? name : rel + '/' + name);
  } else {
    copy(here, there);
  }
}

// -------------------------------------------------------------- timestamps

const URL_FRIENDLY = /^(\d{4})-?(\d{2})-?(\d{2})-(\d{2})(\d{2})(\d{2})Z?$/;

const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const monthLength = (y: number, m: number) =>
  m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;

// Days since 1970-01-01 of a proleptic Gregorian date, and back.
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
function civilFromDays(z: number): [number, number, number] {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

const INSTANT_MIN_SECOND = -31557014167219200n;
const INSTANT_MAX_SECOND = 31556889864403199n;

// Instant.parse(t) (DateTimeFormatter.ISO_INSTANT, JDK 17) as epoch seconds,
// or null where it throws.
function parseInstant(t: string): bigint | null {
  const n = t.length;
  let i = 0;
  const isDigit = (k: number) => k < n && t.charCodeAt(k) >= 0x30 && t.charCodeAt(k) <= 0x39;
  const two = (): number | null => {
    if (!isDigit(i) || !isDigit(i + 1)) return null;
    const v = Number(t.slice(i, i + 2));
    i += 2;
    return v;
  };
  // Literals compare case-insensitively: only 'T' has another case.
  const literal = (ch: string) => {
    if (i < n && (t[i] === ch || (ch === 'T' && t[i] === 't'))) {
      i++;
      return true;
    }
    return false;
  };
  // Year: 4 to 10 digits; a sign, '+' required beyond 4 digits; no "-0".
  if (i === n) return null;
  let negative = false;
  let positive = false;
  if (t[i] === '+') { positive = true; i++; }
  else if (t[i] === '-') { negative = true; i++; }
  const yStart = i;
  if (yStart + 4 > n) return null;
  while (i < Math.min(yStart + 10, n) && isDigit(i)) i++;
  if (i - yStart < 4) return null;
  let year = Number(t.slice(yStart, i));
  if (negative) {
    if (year === 0) return null;
    year = -year;
  } else if (positive ? i - yStart <= 4 : i - yStart > 4) {
    return null;
  }
  if (!literal('-')) return null;
  const month = two();
  if (month === null || !literal('-')) return null;
  const day = two();
  if (day === null || !literal('T')) return null;
  let hour = two();
  if (hour === null || !literal(':')) return null;
  const minute = two();
  if (minute === null || !literal(':')) return null;
  let second = two();
  if (second === null) return null;
  let nano = 0;
  if (i < n && t[i] === '.') {
    i++;
    const fStart = i;
    while (i < Math.min(fStart + 9, n) && isDigit(i)) i++;
    nano = Number((t.slice(fStart, i) + '000000000').slice(0, 9));
  }
  // Offset: "Z" (any case), or +HH:MM[:ss] with each part at most 59.
  if (i === n) return null;
  let offset = 0;
  if (t[i] === 'Z' || t[i] === 'z') {
    i++;
  } else if (t[i] === '+' || t[i] === '-') {
    const sign = t[i] === '-' ? -1 : 1;
    i++;
    const oh = two();
    if (oh === null || oh > 59) return null;
    if (!literal(':')) return null;
    const om = two();
    if (om === null || om > 59) return null;
    let os = 0;
    if (i < n && t[i] === ':' && isDigit(i + 1) && isDigit(i + 2) && Number(t.slice(i + 1, i + 3)) <= 59) {
      os = Number(t.slice(i + 1, i + 3));
      i += 3;
    }
    if (oh > 23) return null; // DateTimeException
    offset = sign * (oh * 3600 + om * 60 + os);
  } else {
    return null;
  }
  if (i !== n) return null;
  let days = 0;
  if (hour === 24 && minute === 0 && second === 0 && nano === 0) {
    hour = 0;
    days = 1;
  } else if (hour === 23 && minute === 59 && second === 60) {
    second = 59;
  }
  if (Math.abs(year) > 1_000_000_001) return null; // beyond Instant's range
  if (month < 1 || month > 12 || day < 1 || day > monthLength(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (Math.abs(offset) > 18 * 3600) return null;
  const secs = BigInt(daysFromCivil(year, month, day) + days) * 86400n
    + BigInt(hour * 3600 + minute * 60 + second - offset);
  if (secs < INSTANT_MIN_SECOND || secs > INSTANT_MAX_SECOND) return null;
  return secs;
}

// DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(UTC).format(instant)
function formatCompact(secs: bigint): string {
  let days = secs / 86400n;
  let sod = secs % 86400n;
  if (sod < 0n) { sod += 86400n; days -= 1n; }
  const [y, m, d] = civilFromDays(Number(days));
  // Instant's range is a year wider than LocalDateTime's: format() throws
  // there, and TimestampUtils did not catch it.
  if (Math.abs(y) > 999_999_999) throw new JavaException('DateTimeException', `Invalid value for Year: ${y}`);
  const s = Number(sod);
  const yoe = y >= 1 ? y : 1 - y; // year of era
  const year = (yoe > 9999 ? '+' : '') + String(yoe).padStart(4, '0');
  const p2 = (v: number) => String(v).padStart(2, '0');
  return `${year}${p2(m)}${p2(d)}-${p2(Math.floor(s / 3600))}${p2(Math.floor(s / 60) % 60)}${p2(s % 60)}`;
}

// TimestampUtils.toCompactTimestamp: YYYYMMDD-HHMMSS in UTC, from the
// URL-friendly forms ("2025-11-21-055532Z", "20251119-175624") or ISO 8601;
// anything else with all but [0-9A-Za-z-] removed.
export function toCompactTimestamp(timestamp: string | null): string {
  if (timestamp === null || timestamp === '') {
    throw new JavaException('IllegalArgumentException', 'Timestamp cannot be null or empty');
  }
  const m = URL_FRIENDLY.exec(timestamp);
  if (m) return `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}`;
  const secs = parseInstant(timestamp);
  if (secs !== null) return formatCompact(secs);
  err(`⚠️  Warning: Failed to parse timestamp '${timestamp}', using sanitized version`);
  return timestamp.replace(/[^0-9A-Za-z-]/g, '');
}

// ---------------------------------------------------------- JSON models

type HistoryMetadata = { branch: string | null; commit: string | null; repository: string | null };
type TrivyResults = { totalVulnerabilities: Map<string, number | null> | null };
type SemgrepResults = { totalErrors: number; totalWarnings: number; totalInfos: number };
type HistoryEntry = {
  channel: string | null; timestamp: string | null; metadata: HistoryMetadata | null;
  trivyFsResults: TrivyResults | null; trivyImageResults: TrivyResults | null;
  semgrepResults: SemgrepResults | null;
};
type ScanHistory = { version: number; scans: (HistoryEntry | null)[] | null };
type TestReportEntry = {
  channel: string | null; timestamp: string | null; metadata: HistoryMetadata | null;
  hasJacoco: boolean; hasSurefire: boolean; dataPath: string | null;
};
type TestReportHistory = { version: number; reports: (TestReportEntry | null)[] | null };

// Fields in the Java classes' declaration order: [name, adapter, primitive,
// initial value].
const HISTORY_METADATA = reflective([
  ['branch', STRING, false, null],
  ['commit', STRING, false, null],
  ['repository', STRING, false, null],
]);
const TRIVY_RESULTS = reflective([
  ['totalVulnerabilities', stringMapOf(INTEGER), false, () => new Map()],
]);
const SEMGREP_RESULTS = reflective([
  ['totalErrors', INTEGER, true, 0],
  ['totalWarnings', INTEGER, true, 0],
  ['totalInfos', INTEGER, true, 0],
]);
const HISTORY_ENTRY = reflective([
  ['channel', STRING, false, null],
  ['timestamp', STRING, false, null],
  ['metadata', HISTORY_METADATA, false, null],
  ['trivyFsResults', TRIVY_RESULTS, false, null],
  ['trivyImageResults', TRIVY_RESULTS, false, null],
  ['semgrepResults', SEMGREP_RESULTS, false, null],
]);
export const HISTORY_STATS = reflective([
  ['trivyFsResults', TRIVY_RESULTS, false, null],
  ['trivyImageResults', TRIVY_RESULTS, false, null],
  ['semgrepResults', SEMGREP_RESULTS, false, null],
]);
export const SCAN_HISTORY = reflective([
  ['version', INTEGER, true, 2],
  ['scans', listOf(HISTORY_ENTRY), false, () => []],
]);
const TEST_REPORT_ENTRY = reflective([
  ['channel', STRING, false, null],
  ['timestamp', STRING, false, null],
  ['metadata', HISTORY_METADATA, false, null],
  ['hasJacoco', BOOLEAN, true, false],
  ['hasSurefire', BOOLEAN, true, false],
  ['dataPath', STRING, false, null],
]);
export const TEST_REPORT_HISTORY = reflective([
  ['version', INTEGER, true, 1],
  ['reports', listOf(TEST_REPORT_ENTRY), false, () => []],
]);
const METADATA_FIELDS = [
  'timestamp', 'channel', 'branch', 'repository', 'commitSha', 'scanId', 'ciJobName',
  'ciJobUrl', 'actorName', 'type', 'orgDisplayName', 'orgLogoUrl', 'repoDisplayName',
] as const;
const CONFIG = reflective([
  ['input', reflective([
    ['outdir', STRING, false, null],
    ['pagesRoot', STRING, false, null],
    ['dashboardBuildDir', STRING, false, null],
  ]), false, null],
  ['metadata', reflective(METADATA_FIELDS.map((f) => [f, STRING, false, null])), false, null],
]);

type Metadata = Record<(typeof METADATA_FIELDS)[number], string | null>;
type Config = {
  input: { outdir: string | null; pagesRoot: string | null; dashboardBuildDir: string | null } | null;
  metadata: Metadata | null;
};

// ------------------------------------------------------------------ config

function parseConfig(configFile: string): { input: NonNullable<Config['input']>; metadata: Metadata } {
  const configPath = jpath(configFile);
  if (!exists(configPath)) {
    throw new JavaException('IllegalArgumentException', `Configuration file not found: ${configFile}`);
  }
  const config = fromJson(readJavaString(configPath), CONFIG) as Config | null;
  const bad = (m: string) => new JavaException('IllegalArgumentException', m);
  if (config === null) throw bad('Configuration is null');
  if (config.input === null) throw bad("Configuration missing 'input' section");
  if (config.metadata === null) throw bad("Configuration missing 'metadata' section");
  if (config.input.outdir === null || config.input.outdir === '') throw bad("Configuration missing 'input.outdir'");
  if (config.metadata.channel === null || config.metadata.channel === '') throw bad("Configuration missing 'metadata.channel'");
  if (config.metadata.timestamp === null || config.metadata.timestamp === '') throw bad("Configuration missing 'metadata.timestamp'");
  return { input: config.input, metadata: config.metadata };
}

// ------------------------------------------------------------ scan results

type JsonObject = Map<string, unknown>;

// ScanResultLoader.loadJson: the file's top-level object, or null if it is
// missing, blank or not a JSON object.
function loadJson(path: string): JsonObject | null {
  if (!exists(path)) return null;
  try {
    return parseJsonObject(readJavaString(path));
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to load JSON from ${path}: ${e.message}`);
    return null;
  }
}

export function parseJsonObject(content: string): JsonObject | null {
  if (isBlank(content)) return null;
  try {
    return fromJson(content, JSON_OBJECT) as JsonObject | null;
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to parse JSON: ${e.message}`);
    return null;
  }
}

function getString(obj: JsonObject | null, key: string, defaultValue: string): string {
  if (obj === null || !obj.has(key) || isJsonNull(obj.get(key))) return defaultValue;
  const value = asString(obj.get(key));
  return !isBlank(value) ? value : defaultValue;
}

type VulnStats = { critical: number; high: number; medium: number; low: number; scanned: boolean };

// FindingsTransformer.parseTrivyVulnStats / parseTrivyMisconfigStats: a
// malformed part stops the count where it is, keeping what was counted.
//
// Unlike the Java builder, a misconfiguration check that passed is not
// counted: the scans run with --include-non-failures (Makefile.scanners), so
// the report lists passed checks too, with "Status": "PASS" and the severity a
// failure would have. An entry without a Status is counted, as before.
function trivyStats(json: JsonObject | null, member: string): VulnStats {
  const stats = { critical: 0, high: 0, medium: 0, low: 0, scanned: false };
  if (json === null) return stats;
  stats.scanned = true;
  try {
    if (!json.has('Results')) return stats;
    for (const re of elements(memberArray(json, 'Results'))) {
      const r = asObject(re);
      if (!r.has(member) || isJsonNull(r.get(member))) continue;
      for (const ve of elements(memberArray(r, member))) {
        const v = asObject(ve);
        if (member === 'Misconfigurations' && getString(v, 'Status', 'FAIL') !== 'FAIL') continue;
        switch (getString(v, 'Severity', 'UNKNOWN').toUpperCase()) {
          case 'CRITICAL': stats.critical++; break;
          case 'HIGH': stats.high++; break;
          case 'MEDIUM': stats.medium++; break;
          case 'LOW': stats.low++; break;
        }
      }
    }
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to parse Trivy ${member === 'Vulnerabilities' ? 'vulnerability' : 'misconfiguration'} stats: ${e.message}`);
  }
  return stats;
}

function semgrepStats(semgrep: JsonObject | null) {
  const stats = { errors: 0, warnings: 0, infos: 0 };
  if (semgrep !== null && semgrep.has('results')) {
    try {
      for (const e of elements(memberArray(semgrep, 'results'))) {
        const extra = memberObject(asObject(e), 'extra');
        if (extra !== null && extra.has('severity')) {
          switch (asString(extra.get('severity')).toUpperCase()) {
            case 'ERROR': stats.errors++; break;
            case 'WARNING': stats.warnings++; break;
            case 'INFO': stats.infos++; break;
          }
        }
      }
    } catch (e) {
      if (!(e instanceof JavaException)) throw e;
      err(`⚠️  Failed to parse Semgrep stats: ${e.message}`);
    }
  }
  return stats;
}

// HistoryStats.TrivyResults.from: vulnerabilities and misconfigurations
// together, null if the scan did not run.
function trivyResults(vulns: VulnStats, misconfigs: VulnStats): TrivyResults | null {
  const totals = new Map<string, number>();
  for (const s of [vulns, misconfigs]) {
    if (!s.scanned) continue;
    for (const [k, v] of [['CRITICAL', s.critical], ['HIGH', s.high], ['MEDIUM', s.medium], ['LOW', s.low]] as const) {
      totals.set(k, (totals.get(k) ?? 0) + v);
    }
  }
  return totals.size === 0 ? null : { totalVulnerabilities: totals };
}

type Results = Pick<HistoryEntry, 'trivyFsResults' | 'trivyImageResults' | 'semgrepResults'>;

// FindingsTransformer.extractStats + HistoryStats.from: what the history
// entry records of the results, null if nothing (no Trivy result, no
// Semgrep finding).
export function historyResults(trivyFs: JsonObject | null, trivyImage: JsonObject | null,
  semgrep: JsonObject | null): Results | null {
  const fsResults = trivyResults(trivyStats(trivyFs, 'Vulnerabilities'), trivyStats(trivyFs, 'Misconfigurations'));
  const imageResults = trivyResults(trivyStats(trivyImage, 'Vulnerabilities'), trivyStats(trivyImage, 'Misconfigurations'));
  const sg = semgrepStats(semgrep);
  const semgrepResults = sg.errors === 0 && sg.warnings === 0 && sg.infos === 0
    ? null : { totalErrors: sg.errors, totalWarnings: sg.warnings, totalInfos: sg.infos };
  if (fsResults === null && imageResults === null && semgrepResults === null) return null;
  return { trivyFsResults: fsResults, trivyImageResults: imageResults, semgrepResults };
}

// ----------------------------------------------------------------- history

function readHistory(historyPath: string): ScanHistory {
  const fresh = (): ScanHistory => ({ version: 2, scans: [] });
  if (!exists(historyPath)) return fresh();
  try {
    const json = readJavaString(historyPath);
    if (isBlank(json)) return fresh();
    const history = fromJson(json, SCAN_HISTORY) as ScanHistory | null;
    if (history === null) {
      err('⚠️  Scan history JSON is null, starting fresh');
      return fresh();
    }
    if (history.scans === null) history.scans = [];
    if (history.version < 2) {
      out(`   📦 Upgrading scan history from v${history.version} to v2`);
      history.version = 2;
    }
    history.scans = history.scans.filter((e) => {
      if (e === null || e.channel === null || e.timestamp === null) {
        err('⚠️  Skipping history entry with missing channel or timestamp');
        return false;
      }
      return true;
    });
    return history;
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to read existing scan history (corrupt format): ${e.message}`);
    return fresh();
  }
}

function readTestReportHistory(historyPath: string): TestReportHistory {
  const fresh = (): TestReportHistory => ({ version: 1, reports: [] });
  if (!exists(historyPath)) return fresh();
  try {
    const json = readJavaString(historyPath);
    if (isBlank(json)) return fresh();
    const history = fromJson(json, TEST_REPORT_HISTORY) as TestReportHistory | null;
    if (history === null) {
      err('⚠️  Test report history JSON is null, starting fresh');
      return fresh();
    }
    if (history.reports === null) history.reports = [];
    history.reports = history.reports.filter((e) => {
      if (e === null || e.channel === null || e.timestamp === null) {
        err('⚠️  Skipping test report entry with missing channel or timestamp');
        return false;
      }
      return true;
    });
    return history;
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to read existing test report history (corrupt format): ${e.message}`);
    return fresh();
  }
}

// Replaces any entry of the same channel and timestamp, sorts by timestamp
// (stable, by UTF-16 units as String.compareTo) and keeps the newest
// MAX_HISTORY_ENTRIES.
function addEntry<E extends { channel: string | null; timestamp: string | null }>(
  list: E[], entry: E, what: string,
): E[] {
  let result = list.filter((e) => !(entry.channel === e.channel && entry.timestamp === e.timestamp));
  result.push(entry);
  result.sort((a, b) => (a.timestamp! < b.timestamp! ? -1 : a.timestamp! > b.timestamp! ? 1 : 0));
  if (result.length > MAX_HISTORY_ENTRIES) {
    const toRemove = result.length - MAX_HISTORY_ENTRIES;
    out(`   📦 Removing ${toRemove} oldest ${what} history entries (limit: ${MAX_HISTORY_ENTRIES})`);
    result = result.slice(toRemove);
  }
  return result;
}

function appendScanHistory(dataRoot: string, channel: string, timestamp: string,
  metadata: HistoryMetadata, results: Results | null) {
  try {
    const histDir = resolve(dataRoot, 'hist');
    createDirectories(histDir);
    const historyPath = resolve(histDir, 'scan-history.json');
    const history = readHistory(historyPath);
    const entry: HistoryEntry = {
      channel, timestamp,
      metadata,
      trivyFsResults: results?.trivyFsResults ?? null,
      trivyImageResults: results?.trivyImageResults ?? null,
      semgrepResults: results?.semgrepResults ?? null,
    };
    history.scans = addEntry(history.scans as HistoryEntry[], entry, 'scan');
    writeJavaString(historyPath, toJson(history, SCAN_HISTORY));
    out(`   ✅ Updated scan-history.json at ${historyPath} (${history.scans.length} entries)`);
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to append scan history: ${e.message}`);
  }
}

function appendTestReportHistory(dataRoot: string, channel: string, timestamp: string,
  metadata: HistoryMetadata, hasJacoco: boolean, hasSurefire: boolean, dataPath: string) {
  try {
    const histDir = resolve(dataRoot, 'hist');
    createDirectories(histDir);
    const historyPath = resolve(histDir, 'test-report-history.json');
    const history = readTestReportHistory(historyPath);
    const entry: TestReportEntry = { channel, timestamp, metadata, hasJacoco, hasSurefire, dataPath };
    history.reports = addEntry(history.reports as TestReportEntry[], entry, 'test report');
    writeJavaString(historyPath, toJson(history, TEST_REPORT_HISTORY));
    out(`   ✅ Updated test-report-history.json at ${historyPath} (${history.reports.length} entries)`);
  } catch (e) {
    if (!(e instanceof JavaException)) throw e;
    err(`⚠️  Failed to append test report history: ${e.message}`);
  }
}

// scan-run.json: {timestamp, metadata: {the non-empty of branch, commit,
// repository}}, both maps in java.util.HashMap order.
function writeMetadataJson(targetDir: string, timestamp: string, metadata: HistoryMetadata) {
  const inner = new Map<string, string>();
  for (const key of ['branch', 'commit', 'repository'] as const) {
    const v = metadata[key];
    if (v !== null && v !== '') inner.set(key, v);
  }
  const ordered = new Map(javaHashOrder([...inner.keys()]).map((k) => [k, inner.get(k)!]));
  const json = new Map<string, unknown>([['timestamp', timestamp], ['metadata', ordered]]);
  const outer = new Map(javaHashOrder([...json.keys()]).map((k) => [k, json.get(k)]));
  const adapter = {
    write(w: { beginObject(): void; endObject(): void; name(n: string): void; value(s: string): void }, m: Map<string, unknown>) {
      w.beginObject();
      for (const [k, v] of m) {
        w.name(k);
        if (v instanceof Map) adapter.write(w, v as Map<string, unknown>);
        else w.value(v as string);
      }
      w.endObject();
    },
  };
  writeJavaString(resolve(targetDir, 'scan-run.json'), toJson(outer, adapter));
  out('   ✅ Wrote scan-run.json');
}

function copyResultFiles(sourceDir: string, targetDir: string) {
  const source = jpath(sourceDir);
  for (const filename of ['trivy-fs-results.json', 'trivy-image-results.json', 'semgrep-results.json', 'DEPENDABOT_SUMMARY.md']) {
    const srcFile = resolve(source, filename);
    if (exists(srcFile)) {
      copy(srcFile, resolve(targetDir, filename));
      out(`   ✅ Copied ${filename}`);
    }
  }
  for (const dirname of ['coverage', 'tests']) {
    const srcDir = resolve(source, dirname);
    if (isDirectory(srcDir)) {
      copyDirectory(srcDir, resolve(targetDir, dirname));
      out(`   ✅ Copied ${dirname}/`);
    }
  }
}

function mergeDashboard(pagesRoot: string, dashboardDir: string) {
  out(`🎨 Merging dashboard from: ${dashboardDir}`);
  if (!exists(dashboardDir)) {
    err(`⚠️  Dashboard directory not found: ${dashboardDir}`);
    return;
  }
  for (const [source, rel] of walk(dashboardDir)) {
    if (!isRegularFile(source)) continue;
    const target = resolve(pagesRoot, rel);
    const dir = parent(target);
    if (dir === null) throw new JavaException('NullPointerException', 'parent');
    createDirectories(dir);
    copy(source, target);
  }
  out('   ✅ Dashboard merged successfully');
}

function processData(outputDir: string, dataRoot: string, channel: string, isoTimestamp: string,
  compactTimestamp: string, meta: Metadata) {
  const dataRunsPath = resolve(resolve(resolve(dataRoot, 'runs'), channel), compactTimestamp);
  createDirectories(dataRunsPath);

  const outPath = jpath(outputDir);
  const trivyFs = loadJson(resolve(outPath, 'trivy-fs-results.json'));
  const trivyImage = loadJson(resolve(outPath, 'trivy-image-results.json'));
  const semgrep = loadJson(resolve(outPath, 'semgrep-results.json'));

  const metadata: HistoryMetadata = { branch: meta.branch, commit: meta.commitSha, repository: meta.repository };

  const results = historyResults(trivyFs, trivyImage, semgrep);

  copyResultFiles(outputDir, dataRunsPath);
  writeMetadataJson(dataRunsPath, isoTimestamp, metadata);

  const type = meta.type;
  if (type === null || type === '' || type === 'security-scan') {
    appendScanHistory(dataRoot, channel, compactTimestamp, metadata, results);
  } else if (type === 'test-report') {
    const hasJacoco = isDirectory(resolve(dataRunsPath, 'coverage'));
    const hasSurefire = isDirectory(resolve(dataRunsPath, 'tests'));
    const dataPath = `data/runs/${channel}/${compactTimestamp}`;
    appendTestReportHistory(dataRoot, channel, compactTimestamp, metadata, hasJacoco, hasSurefire, dataPath);
  } else {
    out(`   ℹ️  Skipping history update (unknown type: ${type})`);
  }

  out('✅ Data processing complete!');
  out(`   Run data: ${dataRunsPath}`);
}

export function main(args: string[]) {
  if (args.length < 1) {
    err('Usage: site-builder.ts <config_json>');
    process.exitCode = 1;
    return;
  }
  try {
    const config = parseConfig(args[0]);
    const timestamp = config.metadata.timestamp!;
    const channel = config.metadata.channel!;
    const compactTimestamp = toCompactTimestamp(timestamp);

    out(`📦 Processing scan data for: ${timestamp}`);
    out(`   Compact timestamp: ${compactTimestamp}`);
    out(`   Channel: ${channel}`);

    const pagesPath = jpath(config.input.pagesRoot);
    const dataRoot = resolve(pagesPath, 'data');
    createDirectories(dataRoot);
    out('📁 Data root: /data/ (single-tenant mode)');

    const dashboardBuildDir = config.input.dashboardBuildDir;
    if (dashboardBuildDir !== null && dashboardBuildDir !== '') {
      mergeDashboard(pagesPath, jpath(dashboardBuildDir));
    }

    processData(config.input.outdir!, dataRoot, channel, timestamp, compactTimestamp, config.metadata);
  } catch (e) {
    err(`Exception in thread "main" ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
