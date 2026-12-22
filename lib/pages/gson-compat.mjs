// The parts of Java and Gson 2.10.1 that the Pages site builder
// (site-builder.ts) and delete-scan.mjs depend on for their output, so that
// both write byte for byte what the Java versions they replace wrote from the
// same input. Node built-ins only; plain JavaScript so that delete-scan.mjs
// runs on any Node, without type stripping.
//
// What is reproduced, and why it is not JSON.parse/JSON.stringify:
//   - Gson reads leniently (comments, single quotes, unquoted names and
//     strings, "=>" separators, missing array values as null, ")]}'" prefix),
//     but checks for trailing content strictly. JsonReader below is a
//     transliteration of com.google.gson.stream.JsonReader, buffer and all:
//     its 1024-char buffer shows through in edge cases (a number literal of
//     1024 characters or more is read as an unquoted string).
//   - Gson writes HTML-safe strings (<, >, &, = and ' as \u003c and so on),
//     escapes U+2028/U+2029, indents with two spaces, drops object members
//     whose value is null (serializeNulls off) and never adds a final newline.
//   - Numbers read into an Object are Java doubles and are written with
//     Double.toString as JDK 17 does it: 5 becomes 5.0, 1.0E7, and some
//     values get JDK 17's own, not the shortest, digits.
//   - int fields go through JsonReader.nextInt: Integer.parseInt (any Unicode
//     decimal digit), then Double.parseDouble with Java's grammar ("5d",
//     "0x1p3", " 7 ") and a check that the value is integral.
//   - Files are decoded as UTF-8 strictly (malformed input is an error, a
//     byte order mark is kept and then skipped by the reader) and a string
//     with an unpaired surrogate cannot be written, as Files.writeString.

import fs from 'node:fs';

// ---------------------------------------------------------------- errors

// A Java exception. Callers care about which ones are caught, not their text.
export class JavaException extends Error {
  constructor(type, message) {
    super(`${type}: ${message}`);
    this.javaType = type;
  }
}
const illegalState = (m) => new JavaException('IllegalStateException', m);
const malformed = (m) => new JavaException('MalformedJsonException', m);
const numberFormat = (m) => new JavaException('NumberFormatException', m);
const jsonSyntax = (m) => new JavaException('JsonSyntaxException', m);

// ---------------------------------------------------------- java.lang bits

// Character.isWhitespace for one code point.
function isJavaWhitespace(cp) {
  if (cp === 0x00a0 || cp === 0x2007 || cp === 0x202f) return false;
  if ((cp >= 0x09 && cp <= 0x0d) || (cp >= 0x1c && cp <= 0x1f)) return true;
  return /[\p{Zs}\p{Zl}\p{Zp}]/u.test(String.fromCodePoint(cp));
}

// String.isBlank: empty or only Character.isWhitespace code points.
export function isBlank(s) {
  for (const ch of s) {
    if (!isJavaWhitespace(ch.codePointAt(0))) return false;
  }
  return true;
}

// String.trim: strips chars <= U+0020 at both ends.
function javaTrim(s) {
  let a = 0;
  let b = s.length;
  while (a < b && s.charCodeAt(a) <= 0x20) a++;
  while (b > a && s.charCodeAt(b - 1) <= 0x20) b--;
  return s.slice(a, b);
}

// Character.digit(c, 10) for a UTF-16 unit: the value of a Unicode decimal
// digit (general category Nd), else -1. Nd digits come in runs of ten.
let ndValues = null;
function javaDigit(unit) {
  if (unit >= 0x30 && unit <= 0x39) return unit - 0x30;
  if (unit < 0x80 || (unit >= 0xd800 && unit <= 0xdfff)) return -1;
  if (ndValues === null) {
    ndValues = new Map();
    let run = 0;
    for (let c = 0x80; c <= 0xffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) { run = 0; continue; }
      if (/\p{Nd}/u.test(String.fromCharCode(c))) {
        ndValues.set(c, run % 10);
        run++;
      } else {
        run = 0;
      }
    }
  }
  const v = ndValues.get(unit);
  return v === undefined ? -1 : v;
}

// Integer.parseInt(s), radix 10.
function javaParseInt(s) {
  const len = s.length;
  if (len === 0) throw numberFormat(`For input string: "${s}"`);
  let i = 0;
  let negative = false;
  let limit = -2147483647;
  const first = s.charCodeAt(0);
  if (first < 0x30) {
    if (first === 0x2d) { negative = true; limit = -2147483648; }
    else if (first !== 0x2b) throw numberFormat(`For input string: "${s}"`);
    if (len === 1) throw numberFormat(`For input string: "${s}"`);
    i++;
  }
  const multmin = Math.trunc(limit / 10);
  let result = 0;
  while (i < len) {
    const digit = javaDigit(s.charCodeAt(i++));
    if (digit < 0 || result < multmin) throw numberFormat(`For input string: "${s}"`);
    result *= 10;
    if (result < limit + digit) throw numberFormat(`For input string: "${s}"`);
    result -= digit;
  }
  return (negative ? result : -result) | 0;
}

// A non-negative BigInt times 2^exp2, rounded to the nearest double (ties to
// even), as Java's hexadecimal floating-point parsing does.
function bigTimesPow2ToDouble(m, exp2, negative) {
  const sign = negative ? -1 : 1;
  if (m === 0n) return sign * 0;
  const bits = m.toString(2).length;
  const e = bits - 1 + exp2; // the value is in [2^e, 2^(e+1))
  if (e > 1023) return sign * Infinity;
  // Significant bits available: 53, fewer for a subnormal result.
  const prec = Math.min(53, e + 1075);
  if (prec < 0) return sign * 0; // below half the smallest subnormal
  if (prec === 0) {
    // In [2^-1075, 2^-1074): exactly half rounds to even (zero).
    return m === 1n << BigInt(bits - 1) ? sign * 0 : sign * Number.MIN_VALUE;
  }
  const shift = bits - prec;
  let q = m;
  if (shift > 0) {
    const b = BigInt(shift);
    q = m >> b;
    const rem = m - (q << b);
    const half = 1n << (b - 1n);
    if (rem > half || (rem === half && (q & 1n) === 1n)) q += 1n;
  }
  // q has at most 54 bits and 2^k is a double: the product is exact (or
  // overflows to infinity, as the rounding does).
  const k = exp2 + Math.max(shift, 0);
  return sign * Number(q) * 2 ** k;
}

// Double.parseDouble(s), JDK 17 grammar (FloatingDecimal.readJavaFormatString).
export function javaParseDouble(input) {
  const s = javaTrim(input);
  const fail = () => numberFormat(s.length === 0 ? 'empty String' : `For input string: "${s}"`);
  if (s.length === 0) throw fail();
  let m = /^([+-]?)(NaN|Infinity)$/.exec(s);
  if (m) {
    if (m[2] === 'NaN') return NaN;
    return m[1] === '-' ? -Infinity : Infinity;
  }
  if (/^[+-]?0[xX]/.test(s)) {
    m = /^([+-])?0[xX](?:([0-9a-fA-F]+)\.?|([0-9a-fA-F]*)\.([0-9a-fA-F]+))[pP]([+-])?([0-9]+)[fFdD]?$/.exec(s);
    if (!m) throw fail();
    const intPart = m[2] !== undefined ? m[2] : m[3];
    const fracPart = m[2] !== undefined ? '' : m[4];
    const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
    const mant = BigInt('0x' + digits);
    // Exponents beyond any double's range only decide zero or infinity.
    const expDigits = m[6].replace(/^0+/, '') || '0';
    let exp = expDigits.length > 9 ? 1e9 : Number(expDigits);
    if (m[5] === '-') exp = -exp;
    return bigTimesPow2ToDouble(mant, exp - 4 * fracPart.length, m[1] === '-');
  }
  m = /^([+-]?)((?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)[fFdD]?$/.exec(s);
  if (!m) throw fail();
  const v = Number(m[2]);
  return m[1] === '-' ? -v : v;
}

// The (int) cast of a double.
function d2i(d) {
  if (Number.isNaN(d)) return 0;
  if (d >= 2147483647) return 2147483647;
  if (d <= -2147483648) return -2147483648;
  return Math.trunc(d) | 0;
}

// Double.toString(d) as JDK 17 writes it: a transliteration of
// jdk.internal.math.FloatingDecimal.BinaryToASCIIBuffer (dtoa, roundup,
// getChars), FDBigInteger replaced by BigInt. JDK 19 and later print the
// shortest digits that read back to the value; JDK 17 does not always
// (2.0E54 is 2.0000000000000002E54 there, 1.0E23 is 9.999999999999999E22),
// and JDK 17 is what the Java version ran on.
const N_5_BITS = [0, 3, 5, 7, 10, 12, 14, 17, 19, 21, 24, 26, 28, 31, 33, 35, 38, 40, 42, 45, 47, 49, 52, 54, 56, 59, 61];
const LONG_5_POW_LENGTH = 27;
const INSIGNIFICANT_DIGITS = [
  0, 0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 5, 5, 5, 6, 6, 6, 6, 7, 7, 7,
  8, 8, 8, 9, 9, 9, 9, 10, 10, 10, 11, 11, 11,
  12, 12, 12, 12, 13, 13, 13, 14, 14, 14,
  15, 15, 15, 15, 16, 16, 16, 17, 17, 17,
  18, 18, 18, 19,
];
const f64 = new DataView(new ArrayBuffer(8));

function trailingZeros(x) {
  let n = 0;
  while ((x & 1n) === 0n) { x >>= 1n; n++; }
  return n;
}

// estimateDecExp: floor of a cheap log10 estimate, computed in doubles.
function estimateDecExp(fractBits, binExp) {
  f64.setBigUint64(0, 0x3ff0000000000000n | (fractBits & 0xfffffffffffffn));
  const d2 = f64.getFloat64(0);
  const d = (d2 - 1.5) * 0.289529654 + 0.176091259 + binExp * 0.301029995663981;
  return Math.floor(d) | 0;
}

function dtoa(d) {
  f64.setFloat64(0, d);
  const dBits = f64.getBigUint64(0);
  let fractBits = dBits & 0xfffffffffffffn;
  let binExp = Number((dBits >> 52n) & 0x7ffn);
  let nSignificantBits;
  if (binExp === 0) {
    const leadingZeros = 64 - fractBits.toString(2).length;
    const shift = leadingZeros - 11;
    fractBits <<= BigInt(shift);
    binExp = 1 - shift;
    nSignificantBits = 64 - leadingZeros;
  } else {
    fractBits |= 1n << 52n;
    nSignificantBits = 53;
  }
  binExp -= 1023;

  let digits = [];
  let decExponent;
  const tailZeros = trailingZeros(fractBits);
  const nFractBits = 53 - tailZeros;
  const nTinyBits = Math.max(0, nFractBits - binExp - 1);
  if (binExp <= 62 && binExp >= -21 && nTinyBits < LONG_5_POW_LENGTH
    && nFractBits + N_5_BITS[nTinyBits] < 64 && nTinyBits === 0) {
    // An integer below 2^63: developLongDigits.
    const insignificant = binExp > nSignificantBits
      ? ((p2) => (p2 > 1 && p2 < INSIGNIFICANT_DIGITS.length ? INSIGNIFICANT_DIGITS[p2] : 0))(binExp - nSignificantBits - 1)
      : 0;
    let lvalue = binExp >= 52 ? fractBits << BigInt(binExp - 52) : fractBits >> BigInt(52 - binExp);
    let dexp = 0;
    if (insignificant !== 0) {
      const pow10 = 10n ** BigInt(insignificant);
      const residue = lvalue % pow10;
      lvalue /= pow10;
      dexp += insignificant;
      if (residue >= (pow10 >> 1n)) lvalue += 1n;
    }
    let str = lvalue.toString();
    const stripped = str.replace(/0+$/, '');
    dexp += str.length - stripped.length;
    str = stripped;
    return { digits: str, decExponent: dexp + str.length };
  }

  let decExp = estimateDecExp(fractBits, binExp);
  const B5 = Math.max(0, -decExp);
  let B2 = B5 + nTinyBits + binExp;
  const S5 = Math.max(0, decExp);
  let S2 = S5 + nTinyBits;
  const M5 = B5;
  let M2 = B2 - nSignificantBits;
  fractBits >>= BigInt(tailZeros);
  B2 -= nFractBits - 1;
  const common2factor = Math.min(B2, S2);
  B2 -= common2factor;
  S2 -= common2factor;
  M2 -= common2factor;
  if (nFractBits === 1) M2 -= 1;
  if (M2 < 0) {
    B2 -= M2;
    S2 -= M2;
    M2 = 0;
  }
  let low;
  let high;
  let lowDigitDifference;
  const Bbits = nFractBits + B2 + (B5 < N_5_BITS.length ? N_5_BITS[B5] : B5 * 3);
  const tenSbits = S2 + 1 + (S5 + 1 < N_5_BITS.length ? N_5_BITS[S5 + 1] : (S5 + 1) * 3);
  const pow52 = (p5, p2) => 5n ** BigInt(p5) << BigInt(p2);
  if (Bbits < 64 && tenSbits < 64) {
    // int (Bbits, tenSbits < 32) or long arithmetic, which can overflow in m
    // and b + m: wrap as Java does.
    const width = Bbits < 32 && tenSbits < 32 ? 32 : 64;
    const w = (x) => BigInt.asIntN(width, x);
    let b = w(fractBits * 5n ** BigInt(B5) << BigInt(B2));
    const sv = w(pow52(S5, S2));
    let m = w(pow52(M5, M2));
    const tens = w(sv * 10n);
    let q = Number(b / sv);
    b = w(10n * (b % sv));
    m = w(m * 10n);
    low = b < m;
    high = w(b + m) > tens;
    if (q === 0 && !high) decExp--;
    else digits.push(q);
    if (decExp < -3 || decExp >= 8) high = low = false;
    while (!low && !high) {
      q = Number(b / sv);
      b = w(10n * (b % sv));
      m = w(m * 10n);
      if (m > 0n) {
        low = b < m;
        high = w(b + m) > tens;
      } else {
        low = true;
        high = true;
      }
      digits.push(q);
    }
    lowDigitDifference = BigInt.asIntN(64, w(w(b << 1n) - tens));
  } else {
    let Bval = fractBits * pow52(B5, B2);
    const Sval = pow52(S5, S2);
    let Mval = pow52(M5 + 1, M2 + 1);
    const tenSval = pow52(S5 + 1, S2 + 1);
    let q = Number(Bval / Sval);
    Bval = 10n * (Bval % Sval);
    low = Bval < Mval;
    high = tenSval <= Bval + Mval;
    if (q === 0 && !high) decExp--;
    else digits.push(q);
    if (decExp < -3 || decExp >= 8) high = low = false;
    while (!low && !high) {
      q = Number(Bval / Sval);
      Bval = 10n * (Bval % Sval);
      Mval *= 10n;
      low = Bval < Mval;
      high = tenSval <= Bval + Mval;
      digits.push(q);
    }
    if (high && low) {
      Bval <<= 1n;
      lowDigitDifference = Bval < tenSval ? -1n : Bval > tenSval ? 1n : 0n;
    } else {
      lowDigitDifference = 0n;
    }
  }
  decExponent = decExp + 1;
  const roundup = () => {
    let i = digits.length - 1;
    let q = digits[i];
    if (q === 9) {
      while (q === 9 && i > 0) {
        digits[i] = 0;
        q = digits[--i];
      }
      if (q === 9) {
        decExponent += 1;
        digits[0] = 1;
        return;
      }
    }
    digits[i] = q + 1;
  };
  if (high) {
    if (low) {
      if (lowDigitDifference === 0n) {
        if ((digits[digits.length - 1] & 1) !== 0) roundup();
      } else if (lowDigitDifference > 0n) {
        roundup();
      }
    } else {
      roundup();
    }
  }
  return { digits: digits.join(''), decExponent };
}

export function javaDoubleToString(d) {
  if (Number.isNaN(d)) return 'NaN';
  if (d === Infinity) return 'Infinity';
  if (d === -Infinity) return '-Infinity';
  if (d === 0) return Object.is(d, -0) ? '-0.0' : '0.0';
  const { digits, decExponent } = dtoa(Math.abs(d));
  const nDigits = digits.length;
  let out = d < 0 ? '-' : '';
  if (decExponent > 0 && decExponent < 8) {
    const charLength = Math.min(nDigits, decExponent);
    out += digits.slice(0, charLength);
    if (charLength < decExponent) {
      out += '0'.repeat(decExponent - charLength) + '.0';
    } else {
      out += '.' + (charLength < nDigits ? digits.slice(charLength) : '0');
    }
  } else if (decExponent <= 0 && decExponent > -3) {
    out += '0.' + '0'.repeat(-decExponent) + digits;
  } else {
    out += digits[0] + '.' + (nDigits > 1 ? digits.slice(1) : '0') + 'E';
    out += decExponent <= 0 ? '-' + (-decExponent + 1) : String(decExponent - 1);
  }
  return out;
}

// String.hashCode.
function javaStringHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

// The iteration order of a java.util.HashMap/HashSet of strings filled in
// the given order (duplicates ignored): by bucket of the final table, then
// by insertion. Buckets of eight or more keys (treeified bins) never occur
// for the handful of keys this is used for.
export function javaHashOrder(keys) {
  const unique = [...new Set(keys)];
  let cap = 16;
  while (unique.length > cap * 0.75) cap *= 2;
  const bucket = (k) => {
    const h = javaStringHash(k);
    return (h ^ (h >>> 16)) & (cap - 1);
  };
  return unique
    .map((k, i) => ({ k, i, b: bucket(k) }))
    .sort((x, y) => x.b - y.b || x.i - y.i)
    .map((x) => x.k);
}

// ------------------------------------------------------------ files

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Files.readString(path): UTF-8, malformed input is an error.
//
// Only an I/O error and invalid UTF-8 become Java exceptions, which callers
// may treat as "no such results". A file too large for a string (V8's limit
// is about 512 MiB of text; readFileSync's 2 GiB) is a RangeError and is
// let through, so the run fails instead of recording the scan as not run --
// as Java failed there too, with an OutOfMemoryError nothing caught.
export function readJavaString(path) {
  let bytes;
  try {
    bytes = fs.readFileSync(path);
  } catch (e) {
    if (e instanceof RangeError) throw e;
    throw new JavaException('IOException', e.message);
  }
  try {
    return utf8.decode(bytes);
  } catch (e) {
    if (e instanceof TypeError && e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw new JavaException('MalformedInputException', `Input is not valid UTF-8: ${path}`);
    }
    throw e;
  }
}

// Files.writeString(path, s, UTF_8): an unpaired surrogate is an error, and
// nothing is written then.
export function writeJavaString(path, s) {
  if (!s.isWellFormed()) {
    throw new JavaException('UnmappableCharacterException', `Input length = 1: ${path}`);
  }
  try {
    fs.writeFileSync(path, s, 'utf8');
  } catch (e) {
    throw new JavaException('IOException', e.message);
  }
}

// --------------------------------------------------------------- JsonReader

const PEEKED_NONE = 0;
const PEEKED_BEGIN_OBJECT = 1;
const PEEKED_END_OBJECT = 2;
const PEEKED_BEGIN_ARRAY = 3;
const PEEKED_END_ARRAY = 4;
const PEEKED_TRUE = 5;
const PEEKED_FALSE = 6;
const PEEKED_NULL = 7;
const PEEKED_SINGLE_QUOTED = 8;
const PEEKED_DOUBLE_QUOTED = 9;
const PEEKED_UNQUOTED = 10;
const PEEKED_BUFFERED = 11;
const PEEKED_SINGLE_QUOTED_NAME = 12;
const PEEKED_DOUBLE_QUOTED_NAME = 13;
const PEEKED_UNQUOTED_NAME = 14;
const PEEKED_LONG = 15;
const PEEKED_NUMBER = 16;
const PEEKED_EOF = 17;

const NUMBER_CHAR_NONE = 0;
const NUMBER_CHAR_SIGN = 1;
const NUMBER_CHAR_DIGIT = 2;
const NUMBER_CHAR_DECIMAL = 3;
const NUMBER_CHAR_FRACTION_DIGIT = 4;
const NUMBER_CHAR_EXP_E = 5;
const NUMBER_CHAR_EXP_SIGN = 6;
const NUMBER_CHAR_EXP_DIGIT = 7;

const EMPTY_ARRAY = 1;
const NONEMPTY_ARRAY = 2;
const EMPTY_OBJECT = 3;
const DANGLING_NAME = 4;
const NONEMPTY_OBJECT = 5;
const EMPTY_DOCUMENT = 6;
const NONEMPTY_DOCUMENT = 7;

const MIN_INCOMPLETE_INTEGER = -922337203685477580n; // Long.MIN_VALUE / 10
const LONG_MIN = -9223372036854775808n;
const BUFFER_SIZE = 1024;

const C = (ch) => ch.charCodeAt(0);
const CH_QUOTE = C('"');
const CH_APOS = C("'");
const CH_BACKSLASH = C('\\');
const CH_SLASH = C('/');
const CH_NL = C('\n');

// Tokens, as JsonReader.peek() returns them.
export const T = Object.freeze({
  BEGIN_ARRAY: 'BEGIN_ARRAY', END_ARRAY: 'END_ARRAY',
  BEGIN_OBJECT: 'BEGIN_OBJECT', END_OBJECT: 'END_OBJECT',
  NAME: 'NAME', STRING: 'STRING', NUMBER: 'NUMBER', BOOLEAN: 'BOOLEAN',
  NULL: 'NULL', END_DOCUMENT: 'END_DOCUMENT',
});

class EOFException extends JavaException {
  constructor(m) { super('EOFException', m); }
}

// com.google.gson.stream.JsonReader over a java.io.StringReader.
class JsonReader {
  constructor(text) {
    this.text = text;
    this.next = 0; // StringReader position
    this.lenient = false;
    this.buffer = new Uint16Array(BUFFER_SIZE);
    this.pos = 0;
    this.limit = 0;
    this.lineNumber = 0;
    this.lineStart = 0;
    this.peeked = PEEKED_NONE;
    this.peekedLong = 0n;
    this.peekedNumberLength = 0;
    this.peekedString = null;
    this.stack = [EMPTY_DOCUMENT];
  }

  // StringReader.read(cbuf, off, len)
  read(off, len) {
    if (len === 0) return 0;
    if (this.next >= this.text.length) return -1;
    const n = Math.min(len, this.text.length - this.next);
    for (let i = 0; i < n; i++) this.buffer[off + i] = this.text.charCodeAt(this.next + i);
    this.next += n;
    return n;
  }

  str(start, len) {
    let s = '';
    for (let i = 0; i < len; i += 512) {
      s += String.fromCharCode.apply(null, this.buffer.subarray(start + i, start + Math.min(len, i + 512)));
    }
    return s;
  }

  get top() { return this.stack[this.stack.length - 1]; }
  set top(v) { this.stack[this.stack.length - 1] = v; }

  beginArray() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_BEGIN_ARRAY) {
      this.stack.push(EMPTY_ARRAY);
      this.peeked = PEEKED_NONE;
    } else {
      throw illegalState(`Expected BEGIN_ARRAY but was ${this.peek()}`);
    }
  }

  endArray() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_END_ARRAY) {
      this.stack.pop();
      this.peeked = PEEKED_NONE;
    } else {
      throw illegalState(`Expected END_ARRAY but was ${this.peek()}`);
    }
  }

  beginObject() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_BEGIN_OBJECT) {
      this.stack.push(EMPTY_OBJECT);
      this.peeked = PEEKED_NONE;
    } else {
      throw illegalState(`Expected BEGIN_OBJECT but was ${this.peek()}`);
    }
  }

  endObject() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_END_OBJECT) {
      this.stack.pop();
      this.peeked = PEEKED_NONE;
    } else {
      throw illegalState(`Expected END_OBJECT but was ${this.peek()}`);
    }
  }

  hasNext() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    return p !== PEEKED_END_OBJECT && p !== PEEKED_END_ARRAY && p !== PEEKED_EOF;
  }

  peek() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    switch (p) {
      case PEEKED_BEGIN_OBJECT: return T.BEGIN_OBJECT;
      case PEEKED_END_OBJECT: return T.END_OBJECT;
      case PEEKED_BEGIN_ARRAY: return T.BEGIN_ARRAY;
      case PEEKED_END_ARRAY: return T.END_ARRAY;
      case PEEKED_SINGLE_QUOTED_NAME:
      case PEEKED_DOUBLE_QUOTED_NAME:
      case PEEKED_UNQUOTED_NAME: return T.NAME;
      case PEEKED_TRUE:
      case PEEKED_FALSE: return T.BOOLEAN;
      case PEEKED_NULL: return T.NULL;
      case PEEKED_SINGLE_QUOTED:
      case PEEKED_DOUBLE_QUOTED:
      case PEEKED_UNQUOTED:
      case PEEKED_BUFFERED: return T.STRING;
      case PEEKED_LONG:
      case PEEKED_NUMBER: return T.NUMBER;
      case PEEKED_EOF: return T.END_DOCUMENT;
      default: throw new JavaException('AssertionError', 'peek');
    }
  }

  doPeek() {
    const peekStack = this.top;
    if (peekStack === EMPTY_ARRAY) {
      this.top = NONEMPTY_ARRAY;
    } else if (peekStack === NONEMPTY_ARRAY) {
      const c = this.nextNonWhitespace(true);
      switch (c) {
        case C(']'): return (this.peeked = PEEKED_END_ARRAY);
        case C(';'): this.checkLenient(); break;
        case C(','): break;
        default: throw this.syntaxError('Unterminated array');
      }
    } else if (peekStack === EMPTY_OBJECT || peekStack === NONEMPTY_OBJECT) {
      this.top = DANGLING_NAME;
      if (peekStack === NONEMPTY_OBJECT) {
        const c = this.nextNonWhitespace(true);
        switch (c) {
          case C('}'): return (this.peeked = PEEKED_END_OBJECT);
          case C(';'): this.checkLenient(); break;
          case C(','): break;
          default: throw this.syntaxError('Unterminated object');
        }
      }
      const c = this.nextNonWhitespace(true);
      switch (c) {
        case CH_QUOTE: return (this.peeked = PEEKED_DOUBLE_QUOTED_NAME);
        case CH_APOS:
          this.checkLenient();
          return (this.peeked = PEEKED_SINGLE_QUOTED_NAME);
        case C('}'):
          if (peekStack !== NONEMPTY_OBJECT) return (this.peeked = PEEKED_END_OBJECT);
          throw this.syntaxError('Expected name');
        default:
          this.checkLenient();
          this.pos--;
          if (this.isLiteral(c)) return (this.peeked = PEEKED_UNQUOTED_NAME);
          throw this.syntaxError('Expected name');
      }
    } else if (peekStack === DANGLING_NAME) {
      this.top = NONEMPTY_OBJECT;
      const c = this.nextNonWhitespace(true);
      switch (c) {
        case C(':'): break;
        case C('='):
          this.checkLenient();
          if ((this.pos < this.limit || this.fillBuffer(1)) && this.buffer[this.pos] === C('>')) this.pos++;
          break;
        default: throw this.syntaxError("Expected ':'");
      }
    } else if (peekStack === EMPTY_DOCUMENT) {
      if (this.lenient) this.consumeNonExecutePrefix();
      this.top = NONEMPTY_DOCUMENT;
    } else if (peekStack === NONEMPTY_DOCUMENT) {
      const c = this.nextNonWhitespace(false);
      if (c === -1) return (this.peeked = PEEKED_EOF);
      this.checkLenient();
      this.pos--;
    }

    const c = this.nextNonWhitespace(true);
    switch (c) {
      case C(']'):
        if (peekStack === EMPTY_ARRAY) return (this.peeked = PEEKED_END_ARRAY);
      // fall through
      case C(';'):
      case C(','):
        if (peekStack === EMPTY_ARRAY || peekStack === NONEMPTY_ARRAY) {
          this.checkLenient();
          this.pos--;
          return (this.peeked = PEEKED_NULL);
        }
        throw this.syntaxError('Unexpected value');
      case CH_APOS:
        this.checkLenient();
        return (this.peeked = PEEKED_SINGLE_QUOTED);
      case CH_QUOTE: return (this.peeked = PEEKED_DOUBLE_QUOTED);
      case C('['): return (this.peeked = PEEKED_BEGIN_ARRAY);
      case C('{'): return (this.peeked = PEEKED_BEGIN_OBJECT);
      default: this.pos--;
    }

    let result = this.peekKeyword();
    if (result !== PEEKED_NONE) return result;
    result = this.peekNumber();
    if (result !== PEEKED_NONE) return result;
    if (!this.isLiteral(this.buffer[this.pos])) throw this.syntaxError('Expected value');
    this.checkLenient();
    return (this.peeked = PEEKED_UNQUOTED);
  }

  peekKeyword() {
    let c = this.buffer[this.pos];
    let keyword;
    let keywordUpper;
    let peeking;
    if (c === C('t') || c === C('T')) { keyword = 'true'; keywordUpper = 'TRUE'; peeking = PEEKED_TRUE; }
    else if (c === C('f') || c === C('F')) { keyword = 'false'; keywordUpper = 'FALSE'; peeking = PEEKED_FALSE; }
    else if (c === C('n') || c === C('N')) { keyword = 'null'; keywordUpper = 'NULL'; peeking = PEEKED_NULL; }
    else return PEEKED_NONE;
    const length = keyword.length;
    for (let i = 1; i < length; i++) {
      if (this.pos + i >= this.limit && !this.fillBuffer(i + 1)) return PEEKED_NONE;
      c = this.buffer[this.pos + i];
      if (c !== keyword.charCodeAt(i) && c !== keywordUpper.charCodeAt(i)) return PEEKED_NONE;
    }
    if ((this.pos + length < this.limit || this.fillBuffer(length + 1)) && this.isLiteral(this.buffer[this.pos + length])) {
      return PEEKED_NONE;
    }
    this.pos += length;
    return (this.peeked = peeking);
  }

  peekNumber() {
    let p = this.pos;
    let l = this.limit;
    let value = 0n;
    let negative = false;
    let fitsInLong = true;
    let last = NUMBER_CHAR_NONE;
    let i = 0;
    charactersOfNumber:
    for (; ; i++) {
      if (p + i === l) {
        if (i === BUFFER_SIZE) return PEEKED_NONE;
        if (!this.fillBuffer(i + 1)) break;
        p = this.pos;
        l = this.limit;
      }
      const c = this.buffer[p + i];
      switch (c) {
        case C('-'):
          if (last === NUMBER_CHAR_NONE) { negative = true; last = NUMBER_CHAR_SIGN; continue; }
          if (last === NUMBER_CHAR_EXP_E) { last = NUMBER_CHAR_EXP_SIGN; continue; }
          return PEEKED_NONE;
        case C('+'):
          if (last === NUMBER_CHAR_EXP_E) { last = NUMBER_CHAR_EXP_SIGN; continue; }
          return PEEKED_NONE;
        case C('e'):
        case C('E'):
          if (last === NUMBER_CHAR_DIGIT || last === NUMBER_CHAR_FRACTION_DIGIT) { last = NUMBER_CHAR_EXP_E; continue; }
          return PEEKED_NONE;
        case C('.'):
          if (last === NUMBER_CHAR_DIGIT) { last = NUMBER_CHAR_DECIMAL; continue; }
          return PEEKED_NONE;
        default:
          if (c < 0x30 || c > 0x39) {
            if (!this.isLiteral(c)) break charactersOfNumber;
            return PEEKED_NONE;
          }
          if (last === NUMBER_CHAR_SIGN || last === NUMBER_CHAR_NONE) {
            value = -BigInt(c - 0x30);
            last = NUMBER_CHAR_DIGIT;
          } else if (last === NUMBER_CHAR_DIGIT) {
            if (value === 0n) return PEEKED_NONE; // leading '0'
            const newValue = BigInt.asIntN(64, value * 10n - BigInt(c - 0x30));
            fitsInLong = fitsInLong && (value > MIN_INCOMPLETE_INTEGER || (value === MIN_INCOMPLETE_INTEGER && newValue < value));
            value = newValue;
          } else if (last === NUMBER_CHAR_DECIMAL) {
            last = NUMBER_CHAR_FRACTION_DIGIT;
          } else if (last === NUMBER_CHAR_EXP_E || last === NUMBER_CHAR_EXP_SIGN) {
            last = NUMBER_CHAR_EXP_DIGIT;
          }
      }
    }
    if (last === NUMBER_CHAR_DIGIT && fitsInLong && (value !== LONG_MIN || negative) && (value !== 0n || !negative)) {
      this.peekedLong = negative ? value : -value;
      this.pos += i;
      return (this.peeked = PEEKED_LONG);
    } else if (last === NUMBER_CHAR_DIGIT || last === NUMBER_CHAR_FRACTION_DIGIT || last === NUMBER_CHAR_EXP_DIGIT) {
      this.peekedNumberLength = i;
      return (this.peeked = PEEKED_NUMBER);
    }
    return PEEKED_NONE;
  }

  isLiteral(c) {
    switch (c) {
      case C('/'): case C('\\'): case C(';'): case C('#'): case C('='):
        this.checkLenient();
        return false;
      case C('{'): case C('}'): case C('['): case C(']'): case C(':'): case C(','):
      case C(' '): case C('\t'): case C('\f'): case C('\r'): case C('\n'):
        return false;
      default:
        return true;
    }
  }

  nextName() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    let result;
    if (p === PEEKED_UNQUOTED_NAME) result = this.nextUnquotedValue();
    else if (p === PEEKED_SINGLE_QUOTED_NAME) result = this.nextQuotedValue(CH_APOS);
    else if (p === PEEKED_DOUBLE_QUOTED_NAME) result = this.nextQuotedValue(CH_QUOTE);
    else throw illegalState(`Expected a name but was ${this.peek()}`);
    this.peeked = PEEKED_NONE;
    return result;
  }

  nextString() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    let result;
    if (p === PEEKED_UNQUOTED) result = this.nextUnquotedValue();
    else if (p === PEEKED_SINGLE_QUOTED) result = this.nextQuotedValue(CH_APOS);
    else if (p === PEEKED_DOUBLE_QUOTED) result = this.nextQuotedValue(CH_QUOTE);
    else if (p === PEEKED_BUFFERED) { result = this.peekedString; this.peekedString = null; }
    else if (p === PEEKED_LONG) result = this.peekedLong.toString();
    else if (p === PEEKED_NUMBER) {
      result = this.str(this.pos, this.peekedNumberLength);
      this.pos += this.peekedNumberLength;
    } else throw illegalState(`Expected a string but was ${this.peek()}`);
    this.peeked = PEEKED_NONE;
    return result;
  }

  nextBoolean() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_TRUE) { this.peeked = PEEKED_NONE; return true; }
    if (p === PEEKED_FALSE) { this.peeked = PEEKED_NONE; return false; }
    throw illegalState(`Expected a boolean but was ${this.peek()}`);
  }

  nextNull() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_NULL) { this.peeked = PEEKED_NONE; return; }
    throw illegalState(`Expected null but was ${this.peek()}`);
  }

  nextDouble() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_LONG) {
      this.peeked = PEEKED_NONE;
      return Number(this.peekedLong);
    }
    if (p === PEEKED_NUMBER) {
      this.peekedString = this.str(this.pos, this.peekedNumberLength);
      this.pos += this.peekedNumberLength;
    } else if (p === PEEKED_SINGLE_QUOTED || p === PEEKED_DOUBLE_QUOTED) {
      this.peekedString = this.nextQuotedValue(p === PEEKED_SINGLE_QUOTED ? CH_APOS : CH_QUOTE);
    } else if (p === PEEKED_UNQUOTED) {
      this.peekedString = this.nextUnquotedValue();
    } else if (p !== PEEKED_BUFFERED) {
      throw illegalState(`Expected a double but was ${this.peek()}`);
    }
    this.peeked = PEEKED_BUFFERED;
    const result = javaParseDouble(this.peekedString);
    if (!this.lenient && !Number.isFinite(result)) {
      throw malformed(`JSON forbids NaN and infinities: ${result}`);
    }
    this.peekedString = null;
    this.peeked = PEEKED_NONE;
    return result;
  }

  nextInt() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_LONG) {
      const result = Number(BigInt.asIntN(32, this.peekedLong));
      if (this.peekedLong !== BigInt(result)) throw numberFormat(`Expected an int but was ${this.peekedLong}`);
      this.peeked = PEEKED_NONE;
      return result;
    }
    if (p === PEEKED_NUMBER) {
      this.peekedString = this.str(this.pos, this.peekedNumberLength);
      this.pos += this.peekedNumberLength;
    } else if (p === PEEKED_SINGLE_QUOTED || p === PEEKED_DOUBLE_QUOTED || p === PEEKED_UNQUOTED) {
      if (p === PEEKED_UNQUOTED) this.peekedString = this.nextUnquotedValue();
      else this.peekedString = this.nextQuotedValue(p === PEEKED_SINGLE_QUOTED ? CH_APOS : CH_QUOTE);
      try {
        const result = javaParseInt(this.peekedString);
        this.peeked = PEEKED_NONE;
        return result;
      } catch (e) {
        if (!(e instanceof JavaException && e.javaType === 'NumberFormatException')) throw e;
      }
    } else {
      throw illegalState(`Expected an int but was ${this.peek()}`);
    }
    this.peeked = PEEKED_BUFFERED;
    const asDouble = javaParseDouble(this.peekedString);
    const result = d2i(asDouble);
    if (result !== asDouble) throw numberFormat(`Expected an int but was ${this.peekedString}`);
    this.peekedString = null;
    this.peeked = PEEKED_NONE;
    return result;
  }

  nextQuotedValue(quote) {
    const buffer = this.buffer;
    let builder = null;
    for (;;) {
      let p = this.pos;
      let l = this.limit;
      let start = p;
      while (p < l) {
        const c = buffer[p++];
        if (c === quote) {
          this.pos = p;
          const len = p - start - 1;
          if (builder === null) return this.str(start, len);
          builder.push(this.str(start, len));
          return builder.join('');
        } else if (c === CH_BACKSLASH) {
          this.pos = p;
          const len = p - start - 1;
          if (builder === null) builder = [];
          builder.push(this.str(start, len));
          builder.push(String.fromCharCode(this.readEscapeCharacter()));
          p = this.pos;
          l = this.limit;
          start = p;
        } else if (c === CH_NL) {
          this.lineNumber++;
          this.lineStart = p;
        }
      }
      if (builder === null) builder = [];
      builder.push(this.str(start, p - start));
      this.pos = p;
      if (!this.fillBuffer(1)) throw this.syntaxError('Unterminated string');
    }
  }

  static isUnquotedTerminator(reader, c) {
    switch (c) {
      case C('/'): case C('\\'): case C(';'): case C('#'): case C('='):
        reader.checkLenient();
        return true;
      case C('{'): case C('}'): case C('['): case C(']'): case C(':'): case C(','):
      case C(' '): case C('\t'): case C('\f'): case C('\r'): case C('\n'):
        return true;
      default:
        return false;
    }
  }

  nextUnquotedValue() {
    let builder = null;
    let i = 0;
    findNonLiteralCharacter:
    for (;;) {
      for (; this.pos + i < this.limit; i++) {
        if (JsonReader.isUnquotedTerminator(this, this.buffer[this.pos + i])) break findNonLiteralCharacter;
      }
      if (i < BUFFER_SIZE) {
        if (this.fillBuffer(i + 1)) continue;
        break;
      }
      if (builder === null) builder = [];
      builder.push(this.str(this.pos, i));
      this.pos += i;
      i = 0;
      if (!this.fillBuffer(1)) break;
    }
    const tail = this.str(this.pos, i);
    const result = builder === null ? tail : builder.join('') + tail;
    this.pos += i;
    return result;
  }

  skipQuotedValue(quote) {
    const buffer = this.buffer;
    do {
      let p = this.pos;
      let l = this.limit;
      while (p < l) {
        const c = buffer[p++];
        if (c === quote) {
          this.pos = p;
          return;
        } else if (c === CH_BACKSLASH) {
          this.pos = p;
          this.readEscapeCharacter();
          p = this.pos;
          l = this.limit;
        } else if (c === CH_NL) {
          this.lineNumber++;
          this.lineStart = p;
        }
      }
      this.pos = p;
    } while (this.fillBuffer(1));
    throw this.syntaxError('Unterminated string');
  }

  skipUnquotedValue() {
    do {
      let i = 0;
      for (; this.pos + i < this.limit; i++) {
        if (JsonReader.isUnquotedTerminator(this, this.buffer[this.pos + i])) {
          this.pos += i;
          return;
        }
      }
      this.pos += i;
    } while (this.fillBuffer(1));
  }

  skipValue() {
    let count = 0;
    do {
      let p = this.peeked;
      if (p === PEEKED_NONE) p = this.doPeek();
      switch (p) {
        case PEEKED_BEGIN_ARRAY: this.stack.push(EMPTY_ARRAY); count++; break;
        case PEEKED_BEGIN_OBJECT: this.stack.push(EMPTY_OBJECT); count++; break;
        case PEEKED_END_ARRAY: this.stack.pop(); count--; break;
        case PEEKED_END_OBJECT: this.stack.pop(); count--; break;
        case PEEKED_UNQUOTED: this.skipUnquotedValue(); break;
        case PEEKED_SINGLE_QUOTED: this.skipQuotedValue(CH_APOS); break;
        case PEEKED_DOUBLE_QUOTED: this.skipQuotedValue(CH_QUOTE); break;
        case PEEKED_UNQUOTED_NAME: this.skipUnquotedValue(); break;
        case PEEKED_SINGLE_QUOTED_NAME: this.skipQuotedValue(CH_APOS); break;
        case PEEKED_DOUBLE_QUOTED_NAME: this.skipQuotedValue(CH_QUOTE); break;
        case PEEKED_NUMBER: this.pos += this.peekedNumberLength; break;
        case PEEKED_EOF: return;
        default: break;
      }
      this.peeked = PEEKED_NONE;
    } while (count > 0);
  }

  fillBuffer(minimum) {
    const buffer = this.buffer;
    this.lineStart -= this.pos;
    if (this.limit !== this.pos) {
      this.limit -= this.pos;
      buffer.copyWithin(0, this.pos, this.pos + this.limit);
    } else {
      this.limit = 0;
    }
    this.pos = 0;
    let total;
    while ((total = this.read(this.limit, BUFFER_SIZE - this.limit)) !== -1) {
      this.limit += total;
      if (this.lineNumber === 0 && this.lineStart === 0 && this.limit > 0 && buffer[0] === 0xfeff) {
        this.pos++;
        this.lineStart++;
        minimum++;
      }
      if (this.limit >= minimum) return true;
    }
    return false;
  }

  nextNonWhitespace(throwOnEof) {
    const buffer = this.buffer;
    let p = this.pos;
    let l = this.limit;
    for (;;) {
      if (p === l) {
        this.pos = p;
        if (!this.fillBuffer(1)) break;
        p = this.pos;
        l = this.limit;
      }
      const c = buffer[p++];
      if (c === CH_NL) {
        this.lineNumber++;
        this.lineStart = p;
        continue;
      } else if (c === C(' ') || c === C('\r') || c === C('\t')) {
        continue;
      }
      if (c === CH_SLASH) {
        this.pos = p;
        if (p === l) {
          this.pos--;
          const charsLoaded = this.fillBuffer(2);
          this.pos++;
          if (!charsLoaded) return c;
        }
        this.checkLenient();
        const peek = buffer[this.pos];
        switch (peek) {
          case C('*'):
            this.pos++;
            if (!this.skipTo('*/')) throw this.syntaxError('Unterminated comment');
            p = this.pos + 2;
            l = this.limit;
            continue;
          case CH_SLASH:
            this.pos++;
            this.skipToEndOfLine();
            p = this.pos;
            l = this.limit;
            continue;
          default:
            return c;
        }
      } else if (c === C('#')) {
        this.pos = p;
        this.checkLenient();
        this.skipToEndOfLine();
        p = this.pos;
        l = this.limit;
      } else {
        this.pos = p;
        return c;
      }
    }
    if (throwOnEof) throw new EOFException('End of input');
    return -1;
  }

  checkLenient() {
    if (!this.lenient) throw this.syntaxError('Use JsonReader.setLenient(true) to accept malformed JSON');
  }

  skipToEndOfLine() {
    while (this.pos < this.limit || this.fillBuffer(1)) {
      const c = this.buffer[this.pos++];
      if (c === CH_NL) {
        this.lineNumber++;
        this.lineStart = this.pos;
        break;
      } else if (c === C('\r')) {
        break;
      }
    }
  }

  skipTo(toFind) {
    const length = toFind.length;
    outer:
    for (; this.pos + length <= this.limit || this.fillBuffer(length); this.pos++) {
      if (this.buffer[this.pos] === CH_NL) {
        this.lineNumber++;
        this.lineStart = this.pos + 1;
        continue;
      }
      for (let c = 0; c < length; c++) {
        if (this.buffer[this.pos + c] !== toFind.charCodeAt(c)) continue outer;
      }
      return true;
    }
    return false;
  }

  readEscapeCharacter() {
    if (this.pos === this.limit && !this.fillBuffer(1)) throw this.syntaxError('Unterminated escape sequence');
    const escaped = this.buffer[this.pos++];
    switch (escaped) {
      case C('u'): {
        if (this.pos + 4 > this.limit && !this.fillBuffer(4)) throw this.syntaxError('Unterminated escape sequence');
        let result = 0;
        for (let i = this.pos, end = i + 4; i < end; i++) {
          const c = this.buffer[i];
          result = (result << 4) & 0xffff;
          if (c >= 0x30 && c <= 0x39) result += c - 0x30;
          else if (c >= C('a') && c <= C('f')) result += c - C('a') + 10;
          else if (c >= C('A') && c <= C('F')) result += c - C('A') + 10;
          else throw numberFormat(`\\u${this.str(this.pos, 4)}`);
        }
        this.pos += 4;
        return result;
      }
      case C('t'): return 0x09;
      case C('b'): return 0x08;
      case C('n'): return 0x0a;
      case C('r'): return 0x0d;
      case C('f'): return 0x0c;
      case CH_NL:
        this.lineNumber++;
        this.lineStart = this.pos;
      // fall through
      case CH_APOS:
      case CH_QUOTE:
      case CH_BACKSLASH:
      case CH_SLASH:
        return escaped;
      default:
        throw this.syntaxError('Invalid escape sequence');
    }
  }

  syntaxError(message) {
    return malformed(message);
  }

  consumeNonExecutePrefix() {
    this.nextNonWhitespace(true);
    this.pos--;
    if (this.pos + 5 > this.limit && !this.fillBuffer(5)) return;
    const p = this.pos;
    const b = this.buffer;
    if (b[p] !== C(')') || b[p + 1] !== C(']') || b[p + 2] !== C('}') || b[p + 3] !== CH_APOS || b[p + 4] !== CH_NL) return;
    this.pos += 5;
  }

  // JsonReaderInternalAccess.promoteNameToValue
  promoteNameToValue() {
    let p = this.peeked;
    if (p === PEEKED_NONE) p = this.doPeek();
    if (p === PEEKED_DOUBLE_QUOTED_NAME) this.peeked = PEEKED_DOUBLE_QUOTED;
    else if (p === PEEKED_SINGLE_QUOTED_NAME) this.peeked = PEEKED_SINGLE_QUOTED;
    else if (p === PEEKED_UNQUOTED_NAME) this.peeked = PEEKED_UNQUOTED;
    else throw illegalState(`Expected a name but was ${this.peek()}`);
  }
}

// ------------------------------------------------------------ type adapters
//
// Each adapter is { read(reader), write(writer, value) }, as Gson's
// TypeAdapters. Values: Java null is JS null; a Java object of a reflective
// class is a plain object with the class's fields; Map is a JS Map (insertion
// order, a replaced key keeps its place: LinkedTreeMap); List is an array.

// TypeAdapters.STRING
export const STRING = {
  read(r) {
    const peek = r.peek();
    if (peek === T.NULL) { r.nextNull(); return null; }
    if (peek === T.BOOLEAN) return String(r.nextBoolean());
    return r.nextString();
  },
  write(w, v) { w.value(v); },
};

// TypeAdapters.INTEGER, for int and Integer
export const INTEGER = {
  read(r) {
    if (r.peek() === T.NULL) { r.nextNull(); return null; }
    try {
      return r.nextInt();
    } catch (e) {
      if (e instanceof JavaException && e.javaType === 'NumberFormatException') throw jsonSyntax(e.message);
      throw e;
    }
  },
  write(w, v) {
    if (v === null) w.nullValue();
    else w.rawValue(String(v));
  },
};

// TypeAdapters.BOOLEAN
export const BOOLEAN = {
  read(r) {
    const peek = r.peek();
    if (peek === T.NULL) { r.nextNull(); return null; }
    if (peek === T.STRING) return /^true$/i.test(r.nextString());
    return r.nextBoolean();
  },
  write(w, v) {
    if (v === null) w.nullValue();
    else w.rawValue(v ? 'true' : 'false');
  },
};

// A reflective class adapter (ReflectiveTypeAdapterFactory): fields in
// declaration order, each [name, adapter, primitive, initial value]. Unknown
// members are skipped; a null for a primitive field leaves it as it was.
export function reflective(fields) {
  return {
    create() {
      const o = {};
      for (const [name, , , init] of fields) o[name] = typeof init === 'function' ? init() : init;
      return o;
    },
    read(r) {
      if (r.peek() === T.NULL) { r.nextNull(); return null; }
      const o = this.create();
      try {
        r.beginObject();
        while (r.hasNext()) {
          const name = r.nextName();
          const field = fields.find((f) => f[0] === name);
          if (!field) {
            r.skipValue();
          } else {
            const v = field[1].read(r);
            if (v !== null || !field[2]) o[name] = v;
          }
        }
      } catch (e) {
        if (e instanceof JavaException && e.javaType === 'IllegalStateException') throw jsonSyntax(e.message);
        throw e;
      }
      r.endObject();
      return o;
    },
    write(w, o) {
      if (o === null) { w.nullValue(); return; }
      w.beginObject();
      for (const [name, adapter] of fields) {
        w.name(name);
        adapter.write(w, o[name]);
      }
      w.endObject();
    },
  };
}

// CollectionTypeAdapterFactory, for List<E>
export function listOf(element) {
  return {
    read(r) {
      if (r.peek() === T.NULL) { r.nextNull(); return null; }
      const list = [];
      r.beginArray();
      while (r.hasNext()) list.push(element.read(r));
      r.endArray();
      return list;
    },
    write(w, list) {
      if (list === null) { w.nullValue(); return; }
      w.beginArray();
      for (const e of list) element.write(w, e);
      w.endArray();
    },
  };
}

// MapTypeAdapterFactory for Map<String, V>: a key already holding a non-null
// value is a JsonSyntaxException; the [[key, value], ...] form is accepted.
export function stringMapOf(value) {
  return {
    read(r) {
      const peek = r.peek();
      if (peek === T.NULL) { r.nextNull(); return null; }
      const map = new Map();
      const put = (k, v) => {
        if (k === null) throw new JavaException('NullPointerException', 'key == null');
        const replaced = map.has(k) ? map.get(k) : null;
        map.set(k, v);
        if (replaced !== null) throw jsonSyntax(`duplicate key: ${k}`);
      };
      if (peek === T.BEGIN_ARRAY) {
        r.beginArray();
        while (r.hasNext()) {
          r.beginArray();
          const k = STRING.read(r);
          const v = value.read(r);
          put(k, v);
          r.endArray();
        }
        r.endArray();
      } else {
        r.beginObject();
        while (r.hasNext()) {
          r.promoteNameToValue();
          const k = STRING.read(r);
          const v = value.read(r);
          put(k, v);
        }
        r.endObject();
      }
      return map;
    },
    write(w, map) {
      if (map === null) { w.nullValue(); return; }
      w.beginObject();
      for (const [k, v] of map) {
        w.name(k);
        value.write(w, v);
      }
      w.endObject();
    },
  };
}

// ObjectTypeAdapter with ToNumberPolicy.DOUBLE: objects become Maps (a
// repeated name replaces the value in place), arrays arrays, numbers doubles.
// Written back with each value's runtime type: a double that is NaN or
// infinite cannot be written.
export const OBJECT = {
  read(r) {
    const begin = (peeked) => {
      if (peeked === T.BEGIN_ARRAY) { r.beginArray(); return []; }
      if (peeked === T.BEGIN_OBJECT) { r.beginObject(); return new Map(); }
      return undefined;
    };
    const terminal = (peeked) => {
      switch (peeked) {
        case T.STRING: return r.nextString();
        case T.NUMBER: return r.nextDouble();
        case T.BOOLEAN: return r.nextBoolean();
        case T.NULL: r.nextNull(); return null;
        default: throw illegalState(`Unexpected token: ${peeked}`);
      }
    };
    let peeked = r.peek();
    let current = begin(peeked);
    if (current === undefined) return terminal(peeked);
    const stack = [];
    for (;;) {
      while (r.hasNext()) {
        let name = null;
        if (current instanceof Map) name = r.nextName();
        peeked = r.peek();
        let v = begin(peeked);
        const isNesting = v !== undefined;
        if (!isNesting) v = terminal(peeked);
        if (Array.isArray(current)) current.push(v);
        else current.set(name, v);
        if (isNesting) {
          stack.push(current);
          current = v;
        }
      }
      if (Array.isArray(current)) r.endArray();
      else r.endObject();
      if (stack.length === 0) return current;
      current = stack.pop();
    }
  },
  write(w, v) {
    if (v === null) w.nullValue();
    else if (typeof v === 'string') w.value(v);
    else if (typeof v === 'boolean') w.rawValue(v ? 'true' : 'false');
    else if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        throw new JavaException('IllegalArgumentException', `${javaDoubleToString(v)} is not a valid double value as per JSON specification.`);
      }
      w.rawValue(javaDoubleToString(v));
    } else if (Array.isArray(v)) {
      w.beginArray();
      for (const e of v) OBJECT.write(w, e);
      w.endArray();
    } else {
      w.beginObject();
      for (const [k, e] of v) {
        w.name(k);
        OBJECT.write(w, e);
      }
      w.endObject();
    }
  },
};

// TypeAdapters.JSON_ELEMENT: the JsonElement tree, read without recursion.
// JsonNull is ELEMENT_NULL; a JsonPrimitive is { p: 'string'|'number'|
// 'boolean', v } (a number keeps its text, as LazilyParsedNumber); a
// JsonArray is an array; a JsonObject a Map.
export const ELEMENT_NULL = Object.freeze({ jsonNull: true });
export const ELEMENT = {
  read(r) {
    const begin = (peeked) => {
      if (peeked === T.BEGIN_ARRAY) { r.beginArray(); return []; }
      if (peeked === T.BEGIN_OBJECT) { r.beginObject(); return new Map(); }
      return undefined;
    };
    const terminal = (peeked) => {
      switch (peeked) {
        case T.STRING: return { p: 'string', v: r.nextString() };
        case T.NUMBER: return { p: 'number', v: r.nextString() };
        case T.BOOLEAN: return { p: 'boolean', v: r.nextBoolean() };
        case T.NULL: r.nextNull(); return ELEMENT_NULL;
        default: throw illegalState(`Unexpected token: ${peeked}`);
      }
    };
    let peeked = r.peek();
    let current = begin(peeked);
    if (current === undefined) return terminal(peeked);
    const stack = [];
    for (;;) {
      while (r.hasNext()) {
        let name = null;
        if (current instanceof Map) name = r.nextName();
        peeked = r.peek();
        let v = begin(peeked);
        const isNesting = v !== undefined;
        if (!isNesting) v = terminal(peeked);
        if (Array.isArray(current)) current.push(v);
        else current.set(name, v);
        if (isNesting) {
          stack.push(current);
          current = v;
        }
      }
      if (Array.isArray(current)) r.endArray();
      else r.endObject();
      if (stack.length === 0) return current;
      current = stack.pop();
    }
  },
};

// gson.fromJson(json, JsonObject.class): the object, or null for an empty
// document; anything else that is not an object is an exception.
export const JSON_OBJECT = {
  read(r) {
    const e = ELEMENT.read(r);
    if (!(e instanceof Map)) throw jsonSyntax('Expected a com.google.gson.JsonObject');
    return e;
  },
};

// Gson.fromJson(String, Type) with a default Gson: read leniently, then
// require the rest of the document to be empty, strictly.
export function fromJson(json, adapter) {
  if (json === null) return null;
  const r = new JsonReader(json);
  let isEmpty = true;
  r.lenient = true;
  let object;
  try {
    r.peek();
    isEmpty = false;
    object = adapter.read(r);
  } catch (e) {
    if (e instanceof EOFException && isEmpty) return null;
    if (e instanceof JavaException && ['EOFException', 'IllegalStateException', 'MalformedJsonException'].includes(e.javaType)) {
      throw jsonSyntax(e.message);
    }
    throw e;
  } finally {
    r.lenient = false;
  }
  if (object !== null && r.peek() !== T.END_DOCUMENT) {
    throw jsonSyntax('JSON document was not fully consumed.');
  }
  return object;
}

// --------------------------------------------------------------- JsonWriter

const REPLACEMENTS = [];
for (let i = 0; i <= 0x1f; i++) REPLACEMENTS[i] = '\\u' + i.toString(16).padStart(4, '0');
REPLACEMENTS[C('"')] = '\\"';
REPLACEMENTS[C('\\')] = '\\\\';
REPLACEMENTS[C('\t')] = '\\t';
REPLACEMENTS[C('\b')] = '\\b';
REPLACEMENTS[C('\n')] = '\\n';
REPLACEMENTS[C('\r')] = '\\r';
REPLACEMENTS[C('\f')] = '\\f';
REPLACEMENTS[C('<')] = '\\u003c';
REPLACEMENTS[C('>')] = '\\u003e';
REPLACEMENTS[C('&')] = '\\u0026';
REPLACEMENTS[C('=')] = '\\u003d';
REPLACEMENTS[C("'")] = '\\u0027';

// com.google.gson.stream.JsonWriter as a default pretty-printing Gson sets
// it up: indent "  ", HTML-safe, serializeNulls false.
class JsonWriter {
  constructor() {
    this.out = [];
    this.stack = [EMPTY_DOCUMENT];
    this.deferredName = null;
  }

  get top() { return this.stack[this.stack.length - 1]; }
  set top(v) { this.stack[this.stack.length - 1] = v; }

  beginArray() { this.writeDeferredName(); this.open(EMPTY_ARRAY, '['); }
  endArray() { this.close(EMPTY_ARRAY, NONEMPTY_ARRAY, ']'); }
  beginObject() { this.writeDeferredName(); this.open(EMPTY_OBJECT, '{'); }
  endObject() { this.close(EMPTY_OBJECT, NONEMPTY_OBJECT, '}'); }

  open(empty, bracket) {
    this.beforeValue();
    this.stack.push(empty);
    this.out.push(bracket);
  }

  close(empty, nonempty, bracket) {
    const context = this.top;
    if (context !== nonempty && context !== empty) throw illegalState('Nesting problem.');
    if (this.deferredName !== null) throw illegalState(`Dangling name: ${this.deferredName}`);
    this.stack.pop();
    if (context === nonempty) this.newline();
    this.out.push(bracket);
  }

  name(name) {
    if (this.deferredName !== null) throw illegalState('name');
    this.deferredName = name;
  }

  writeDeferredName() {
    if (this.deferredName !== null) {
      this.beforeName();
      this.string(this.deferredName);
      this.deferredName = null;
    }
  }

  value(s) {
    if (s === null) { this.nullValue(); return; }
    this.writeDeferredName();
    this.beforeValue();
    this.string(s);
  }

  rawValue(text) {
    this.writeDeferredName();
    this.beforeValue();
    this.out.push(text);
  }

  nullValue() {
    if (this.deferredName !== null) {
      this.deferredName = null;
      return; // serializeNulls is off: skip the name and the value
    }
    this.beforeValue();
    this.out.push('null');
  }

  string(value) {
    let s = '"';
    let last = 0;
    const length = value.length;
    for (let i = 0; i < length; i++) {
      const c = value.charCodeAt(i);
      let replacement;
      if (c < 128) {
        replacement = REPLACEMENTS[c];
        if (replacement === undefined) continue;
      } else if (c === 0x2028) {
        replacement = '\\u2028';
      } else if (c === 0x2029) {
        replacement = '\\u2029';
      } else {
        continue;
      }
      if (last < i) s += value.slice(last, i);
      s += replacement;
      last = i + 1;
    }
    if (last < length) s += value.slice(last);
    this.out.push(s + '"');
  }

  newline() {
    this.out.push('\n' + '  '.repeat(this.stack.length - 1));
  }

  beforeName() {
    const context = this.top;
    if (context === NONEMPTY_OBJECT) this.out.push(',');
    else if (context !== EMPTY_OBJECT) throw illegalState('Nesting problem.');
    this.newline();
    this.top = DANGLING_NAME;
  }

  beforeValue() {
    switch (this.top) {
      case NONEMPTY_DOCUMENT: // Gson.toJson writes leniently
      case EMPTY_DOCUMENT:
        this.top = NONEMPTY_DOCUMENT;
        break;
      case EMPTY_ARRAY:
        this.top = NONEMPTY_ARRAY;
        this.newline();
        break;
      case NONEMPTY_ARRAY:
        this.out.push(',');
        this.newline();
        break;
      case DANGLING_NAME:
        this.out.push(': ');
        this.top = NONEMPTY_OBJECT;
        break;
      default:
        throw illegalState('Nesting problem.');
    }
  }
}

// gson.toJson(value) with the given adapter, as a default pretty-printing
// Gson writes it: no trailing newline.
export function toJson(value, adapter) {
  const w = new JsonWriter();
  adapter.write(w, value);
  return w.out.join('');
}

// --------------------------------------------------- JsonElement accessors

export const isJsonNull = (e) => e === ELEMENT_NULL;

// JsonElement.getAsJsonObject()
export function asObject(e) {
  if (e instanceof Map) return e;
  throw illegalState('Not a JSON Object');
}

// JsonObject.getAsJsonArray(name) / getAsJsonObject(name): a cast, so a
// missing member is null and any other kind is a ClassCastException.
export function memberArray(obj, name) {
  const e = obj.has(name) ? obj.get(name) : null;
  if (e === null || Array.isArray(e)) return e;
  throw new JavaException('ClassCastException', `${name} is not a JsonArray`);
}
export function memberObject(obj, name) {
  const e = obj.has(name) ? obj.get(name) : null;
  if (e === null || e instanceof Map) return e;
  throw new JavaException('ClassCastException', `${name} is not a JsonObject`);
}

// JsonElement.getAsString(): a primitive's text, a one-element array's
// element; anything else throws.
export function asString(e) {
  if (Array.isArray(e)) {
    if (e.length === 1) return asString(e[0]);
    throw illegalState(`Array must have size 1, but has size ${e.length}`);
  }
  if (e === ELEMENT_NULL || e instanceof Map) throw new JavaException('UnsupportedOperationException', 'getAsString');
  if (e.p === 'boolean') return String(e.v);
  return e.v;
}

// JsonElement iteration in `for (JsonElement x : array)` over a null array.
export function elements(a) {
  if (a === null) throw new JavaException('NullPointerException', 'array');
  return a;
}
