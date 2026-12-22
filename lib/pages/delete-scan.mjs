// Deletes scans from the site data in the current directory: their entries
// in data/hist/scan-history.json and their data/runs/<channel>/<timestamp>/
// directories (and the channel's directory, once empty).
//
// Usage: node delete-scan.mjs <channel> <timestamps> <mode>
//   node delete-scan.mjs push-to-main 20251122-105346 single
//   node delete-scan.mjs push-to-main 20251122-105346,20251123-143022 list
//   node delete-scan.mjs push-to-main 20251122-105346..20251124-091532 range
//   node delete-scan.mjs push-to-main '*' all
//
// Run by manage-artifacts.yml (DELETE_SCAN) in a job with no permissions,
// on the runner's own Node: built-in modules only, no type stripping.
//
// It replaced delete_scan.java and writes what that wrote (except that it
// refuses channels and timestamps that are not plain names, see SAFE_NAME):
// the history is
// read into plain maps and lists, so every number in it comes back as a Java
// double (5 becomes 5.0) and members whose value is null are dropped, as
// Gson did. test/pages/ checks this against the Java version's output.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  JavaException, OBJECT, stringMapOf, fromJson, toJson, readJavaString,
  writeJavaString, javaHashOrder,
} from './gson-compat.mjs';

const HISTORY = 'data/hist/scan-history.json';
const HISTORY_ADAPTER = stringMapOf(OBJECT);

const out = (line = '') => { process.stdout.write(line + '\n'); };
const err = (line) => { process.stderr.write(line + '\n'); };

class Exit extends Error {
  constructor(code) { super(`exit ${code}`); this.code = code; }
}

// Path.of(first, more...).toString()
function jpath(...parts) {
  const joined = parts.filter((p, i) => i === 0 || p !== '').join('/');
  if (joined.includes('\0')) throw new JavaException('InvalidPathException', 'Nul character not allowed');
  const s = joined.replace(/\/+/g, '/');
  return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s;
}

const exists = (p) => {
  try { fs.statSync(p); return true; } catch { return false; }
};

// String.split(regex) for a literal separator: trailing empty strings go.
function javaSplit(s, sep) {
  if (s === '') return [''];
  const parts = s.split(sep);
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

// String.trim
const javaTrim = (s) => s.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');

// Casts as the Java code makes them: a scan must be a Map, its channel and
// timestamp strings (or absent).
function asScan(scan) {
  if (scan === null) throw new JavaException('NullPointerException', 'scan');
  if (!(scan instanceof Map)) throw new JavaException('ClassCastException', 'scan is not a Map');
  return scan;
}
function asStringOrNull(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new JavaException('ClassCastException', 'not a String');
  return v;
}

function readHistory() {
  const history = fromJson(readJavaString(HISTORY), HISTORY_ADAPTER);
  if (history === null) throw new JavaException('NullPointerException', 'history');
  return history;
}

function scansOf(history) {
  const scans = history.has('scans') ? history.get('scans') : null;
  if (scans !== null && !Array.isArray(scans)) throw new JavaException('ClassCastException', 'scans is not a List');
  return scans;
}

function loadScansFromHistory() {
  if (!exists(HISTORY)) {
    err(`⚠️  scan-history.json not found at: ${HISTORY}`);
    return [];
  }
  return scansOf(readHistory()) ?? [];
}

// Timestamps of the channel's scans, in history order, that pass the filter.
function channelTimestamps(channel, keep) {
  const result = [];
  for (const s of loadScansFromHistory()) {
    const scan = asScan(s);
    if (scan.get('channel') !== channel) continue;
    const ts = asStringOrNull(scan.get('timestamp'));
    if (ts !== null && keep(ts)) result.push(ts);
  }
  return result;
}

// A channel or timestamp becomes a path under data/runs/, so only a plain
// name gets that far: no "/", no "..", no empty string (which would name the
// channel's directory itself). The Java version had no such check: a history
// entry with timestamp "../../x" deleted a directory outside data/runs/.
// manage-artifacts.yml checks the workflow inputs more strictly still.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isSafeName = (s) => SAFE_NAME.test(s);

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0); // String.compareTo's sign

// The timestamps to delete, in the iteration order of the Java HashSet.
function parseTimestamps(channel, input, mode) {
  switch (mode) {
    case 'single':
      if (!isSafeName(input)) {
        err(`Invalid timestamp: '${input}'`);
        throw new Exit(1);
      }
      return javaHashOrder([input]);
    case 'list':
      return javaHashOrder(javaSplit(input, ',').map(javaTrim));
    case 'range': {
      const bounds = javaSplit(input, '..');
      if (bounds.length !== 2) {
        err(`Invalid range format: ${input}`);
        throw new Exit(1);
      }
      const start = javaTrim(bounds[0]);
      const end = javaTrim(bounds[1]);
      return javaHashOrder(channelTimestamps(channel, (ts) => compare(ts, start) >= 0 && compare(ts, end) <= 0));
    }
    case 'all':
      return javaHashOrder(channelTimestamps(channel, () => true));
    default:
      err(`Unknown deletion mode: ${mode}`);
      throw new Exit(1);
  }
}

function deleteScanFromHistory(channel, toDelete) {
  if (!exists(HISTORY)) {
    out('⚠️  scan-history.json not found, skipping history update');
    return 0;
  }
  const history = readHistory();
  const scans = scansOf(history);
  if (scans === null || scans.length === 0) {
    out('⚠️  No scans found in history');
    return 0;
  }
  const filtered = [];
  for (const s of scans) {
    const scan = asScan(s);
    const scanChannel = asStringOrNull(scan.get('channel'));
    const scanTimestamp = asStringOrNull(scan.get('timestamp'));
    if (channel === scanChannel && toDelete.has(scanTimestamp)) {
      out(`   ✅ Removing from history: ${scanTimestamp}`);
    } else {
      filtered.push(s);
    }
  }
  const removed = scans.length - filtered.length;
  if (removed === 0) {
    out('⚠️  No matching scans found in history');
    return 0;
  }
  history.set('scans', filtered);
  writeJavaString(HISTORY, toJson(history, HISTORY_ADAPTER));
  out('✅ Updated scan-history.json');
  out(`   Before: ${scans.length} scans`);
  out(`   After: ${filtered.length} scans`);
  return removed;
}

// Files.walk(start), links not followed.
function walk(start, acc = []) {
  let st;
  try {
    st = fs.lstatSync(start);
  } catch (e) {
    throw new JavaException('UncheckedIOException', e.message);
  }
  acc.push(start);
  if (st.isDirectory()) {
    let d;
    try {
      d = fs.opendirSync(start);
    } catch (e) {
      throw new JavaException('UncheckedIOException', e.message);
    }
    try {
      let e;
      while ((e = d.readSync()) !== null) walk(start + '/' + e.name, acc);
    } finally {
      d.closeSync();
    }
  }
  return acc;
}

// Files.delete
function deletePath(p) {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) fs.rmdirSync(p);
  else fs.unlinkSync(p);
}

function deleteDataDirectories(channel, toDelete) {
  let deleted = 0;
  for (const timestamp of toDelete) {
    const runPath = jpath('data/runs', channel, timestamp);
    if (!exists(runPath)) {
      out(`   ⚠️  Directory not found (already deleted?): ${runPath}`);
      continue;
    }
    // Deepest first: UnixPath order (unsigned bytes), reversed.
    const paths = walk(runPath).sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a)));
    for (const p of paths) {
      try {
        deletePath(p);
      } catch (e) {
        err(`   ⚠️  Failed to delete: ${p} - ${e.message}`);
      }
    }
    out(`   ✅ Deleted directory: ${runPath}`);
    deleted++;
  }
  const channelPath = jpath('data/runs', channel);
  if (exists(channelPath)) {
    let empty;
    try {
      const d = fs.opendirSync(channelPath);
      try { empty = d.readSync() === null; } finally { d.closeSync(); }
    } catch (e) {
      throw new JavaException('IOException', e.message);
    }
    if (empty) {
      try {
        deletePath(channelPath);
      } catch (e) {
        throw new JavaException('IOException', e.message);
      }
      out(`   ✅ Deleted empty channel directory: ${channelPath}`);
    }
  }
  return deleted;
}

export function main(args) {
  if (args.length < 3) {
    err('Usage: delete-scan.mjs <channel> <timestamps> <mode>');
    return 1;
  }
  const [channel, timestampsInput, mode] = args;
  try {
    out('🗑️  Delete Scan Operation');
    out(`   Channel: ${channel}`);
    out(`   Timestamps: ${timestampsInput}`);
    out(`   Mode: ${mode}`);
    out();

    if (!isSafeName(channel)) {
      err(`Invalid channel: '${channel}'`);
      return 1;
    }
    const ordered = parseTimestamps(channel, timestampsInput, mode).filter((ts) => {
      if (isSafeName(ts)) return true;
      err(`⚠️  Skipping a timestamp that is not a plain name: '${ts}'`);
      return false;
    });
    if (ordered.length === 0) {
      out('⚠️  No matching scans found to delete');
      return 0;
    }
    out(`📋 Scans to delete: ${ordered.length}`);
    for (const ts of ordered) out(`   - ${ts}`);
    out();

    const toDelete = new Set(ordered);
    const deletedFromHistory = deleteScanFromHistory(channel, toDelete);
    const deletedDirs = deleteDataDirectories(channel, ordered);

    out();
    out('✅ Deletion complete!');
    out(`   Removed from history: ${deletedFromHistory}`);
    out(`   Deleted directories: ${deletedDirs}`);
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    err(`Exception in thread "main" ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
