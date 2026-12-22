// Checks the parts of lib/pages/site-builder.ts and gson-compat.mjs that
// decide its bytes against the outputs the Java builder (Gson 2.10.1 on
// JDK 17) gave for the same inputs: unit/*.jsonl, one case per line.
//
//   timestamps.jsonl  {in, out}: TimestampUtils.toCompactTimestamp(in)
//   doubles.jsonl     {bits, out}: Double.toString of the double with those bits
//   gson.jsonl        {in, history, object, stats, reports}: the JSON text
//                     read as ScanHistory, as Map<String, Object> (what
//                     delete-scan does), as a scan result the history entry is
//                     counted from (HistoryStats), and as TestReportHistory,
//                     each written back by Gson; "!EXC" where Java threw.
//
// Usage: node test/pages/unit.mjs            check every file
//        node test/pages/unit.mjs emit <kind> <inputs.jsonl>
//                                            print what this port gives, in
//                                            the same format (inputs: one JSON
//                                            string per line; hex bits for
//                                            doubles)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fromJson, toJson, OBJECT, stringMapOf, javaDoubleToString,
} from '../../lib/pages/gson-compat.mjs';
import {
  toCompactTimestamp, SCAN_HISTORY, TEST_REPORT_HISTORY, HISTORY_STATS,
  parseJsonObject, historyResults,
} from '../../lib/pages/site-builder.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAP = stringMapOf(OBJECT);

const attempt = (f) => {
  try {
    return f();
  } catch {
    return '!EXC';
  }
};

// Warnings go to stderr, as the Java code's did; they are not compared.
const quiet = (f) => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    return f();
  } finally {
    process.stderr.write = write;
  }
};

const compute = {
  timestamps: (c) => ({ in: c.in, out: quiet(() => attempt(() => toCompactTimestamp(c.in))) }),
  doubles: (c) => {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt('0x' + c.bits));
    return { bits: c.bits, out: javaDoubleToString(view.getFloat64(0)) };
  },
  gson: (c) => quiet(() => ({
    in: c.in,
    history: attempt(() => toJson(fromJson(c.in, SCAN_HISTORY), SCAN_HISTORY)),
    object: attempt(() => toJson(fromJson(c.in, MAP), MAP)),
    stats: attempt(() => {
      const o = parseJsonObject(c.in);
      return toJson(historyResults(o, o, o), HISTORY_STATS);
    }),
    reports: attempt(() => toJson(fromJson(c.in, TEST_REPORT_HISTORY), TEST_REPORT_HISTORY)),
  })),
};

function readCases(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

if (process.argv[2] === 'emit') {
  const kind = process.argv[3];
  const lines = fs.readFileSync(process.argv[4], 'utf8').split('\n').filter((l) => l !== '');
  for (const line of lines) {
    const c = kind === 'doubles' ? { bits: line.trim() } : { in: JSON.parse(line) };
    process.stdout.write(JSON.stringify(compute[kind](c)) + '\n');
  }
} else {
  let failures = 0;
  let total = 0;
  for (const kind of Object.keys(compute)) {
    const cases = readCases(path.join(here, 'unit', `${kind}.jsonl`));
    for (const expected of cases) {
      total++;
      const actual = compute[kind](expected);
      for (const key of Object.keys(expected)) {
        if (actual[key] !== expected[key]) {
          failures++;
          console.log(`FAIL ${kind} ${JSON.stringify(expected.in ?? expected.bits)}: ${key}`);
          console.log(`  expected ${JSON.stringify(expected[key])}`);
          console.log(`  actual   ${JSON.stringify(actual[key])}`);
          break;
        }
      }
    }
    console.log(`${kind}: ${cases.length} cases`);
  }
  if (failures > 0) {
    console.log(`${failures} of ${total} cases differ from the Java builder's output`);
    process.exit(1);
  }
  console.log(`ok: ${total} cases match the Java builder's output`);
}
