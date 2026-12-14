import fs from 'node:fs';
import path from 'node:path';

export class Bad extends Error {
  constructor(message) {
    super(message);
    this.name = 'Bad';
  }
}

export const FAILING_STATUSES = ['FAILURE', 'WARNING'];
export const CHECK_STATUSES = ['SUCCESS', 'FAILURE', 'WARNING', 'SKIPPED', 'INFO'];

export function createErrors() {
  return { lines: [] };
}

export function addError(errs, line) {
  errs.lines.push(line);
}

export function hasErrors(errs) {
  return errs.lines.length > 0;
}

function formatFsError(filePath, err) {
  const code = err && typeof err.errno === 'number' ? Math.abs(err.errno) : 0;
  const msg = err && err.code ? `${err.code}: ${err.message}` : String(err);
  return `[Errno ${code}] ${msg} ('${filePath}')`;
}

export function readFileSafe(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return { ok: true, value: text };
  } catch (err) {
    return { ok: false, error: formatFsError(filePath, err) };
  }
}

export function readStripped(filePath) {
  const res = readFileSafe(filePath);
  if (!res.ok) return res;
  return { ok: true, value: res.value.trim() };
}

// Mirrors Python's str.splitlines(): empty string -> [], a single trailing \n
// does not produce a trailing empty element, and a CR before LF is stripped.
export function splitLines(text) {
  if (text === '') return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

export function ids(filePath, { allowEmpty = false } = {}) {
  const res = readFileSafe(filePath);
  if (!res.ok) throw new Bad(res.error);
  const values = [];
  for (const line of splitLines(res.value)) {
    const stripped = line.trim();
    if (stripped === '' || line.startsWith('#')) continue;
    values.push(stripped);
  }
  const unique = new Set(values);
  if (unique.size !== values.length || (values.length === 0 && !allowEmpty)) {
    throw new Bad(`manifest has duplicate IDs or is empty: ${filePath}`);
  }
  return values;
}

function parseBullet(line) {
  const m = /^[ \t]+- (\S+)(.*)$/.exec(line);
  if (!m) return null;
  return { id: m[1], rest: m[2] };
}

function sectionLines(text, header, stops) {
  const lines = splitLines(text);
  const index = lines.findIndex((line) => line.includes(header));
  if (index === -1) return null;
  const acc = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (stops.some((stop) => trimmed.startsWith(stop))) {
      return { lines: acc, terminated: true };
    }
    acc.push(lines[i]);
  }
  return { lines: acc, terminated: false };
}

export function runnerList(text) {
  const section = sectionLines(text, 'Server scenarios (test against a server):', [
    'Client scenarios',
    'Run and reported',
  ]);
  if (!section || !section.terminated) {
    throw new Bad('cannot parse official runner server list');
  }
  const out = [];
  for (const line of section.lines) {
    const b = parseBullet(line);
    if (b && /^[ \t\r]*$/.test(b.rest)) {
      out.push(b.id);
    }
  }
  return out;
}

export function runnerUnscored(text) {
  const section = sectionLines(text, 'Run and reported, but never scored:', []);
  if (!section) {
    throw new Bad('cannot parse official runner unscored list');
  }
  const out = [];
  for (const line of section.lines) {
    const b = parseBullet(line);
    if (b && b.rest.replace(/[ \t\r]+$/, '') === ' [server]') {
      out.push(b.id);
    }
  }
  return out;
}

// server-<scenario>-<YYYY-MM-DDThh-mm-ss-<n>Z>
const RESULT_DIR_RE = /^server-(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d+Z)$/;

export function scenarioOfResultDir(name) {
  const m = RESULT_DIR_RE.exec(name);
  return m ? m[1] : null;
}

export function executedScenarios(text) {
  const prefix = '=== Running scenario: ';
  const suffix = ' ===';
  const out = [];
  for (const line of splitLines(text)) {
    if (line.length <= prefix.length + suffix.length) continue;
    if (!line.startsWith(prefix) || !line.endsWith(suffix)) continue;
    const token = line.slice(prefix.length, line.length - suffix.length);
    if (token !== '' && !/[ \t]/.test(token)) {
      out.push(token);
    }
  }
  return out;
}

export function pyQuote(s) {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function pyList(xs) {
  return `[${xs.map(pyQuote).join(', ')}]`;
}

export function counter(xs) {
  const map = new Map();
  for (const x of xs) {
    map.set(x, (map.get(x) ?? 0) + 1);
  }
  return map;
}

export function counterGet(map, key) {
  return map.get(key) ?? 0;
}

export function counterAdd(map, key, amount) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

export function counterEntriesSorted(map) {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function counterTotal(map) {
  let total = 0;
  for (const n of map.values()) total += n;
  return total;
}

export function counterToObject(map) {
  const obj = {};
  for (const [k, v] of counterEntriesSorted(map)) {
    obj[k] = v;
  }
  return obj;
}

export function exact(label, actual, expected, errs) {
  const counts = counter(actual);
  const setActual = [...new Set(actual)].sort();
  const setExpected = [...new Set(expected)].sort();
  const actualSet = new Set(setActual);
  const expectedSet = new Set(setExpected);
  const missing = setExpected.filter((x) => !actualSet.has(x));
  const extra = setActual.filter((x) => !expectedSet.has(x));
  const duplicates = counterEntriesSorted(counts)
    .filter(([, n]) => n !== 1)
    .map(([k]) => k);
  if (missing.length > 0 || extra.length > 0 || duplicates.length > 0) {
    addError(
      errs,
      `${label}: missing=${pyList(missing)}, extra=${pyList(extra)}, duplicates=${pyList(duplicates)}`,
    );
  }
}

export function multisetDiff(label, actual, expected, errs) {
  const actualCounts = counter(actual);
  const expectedCounts = counter(expected);
  const missing = [];
  for (const [key, n] of counterEntriesSorted(expectedCounts)) {
    const delta = n - counterGet(actualCounts, key);
    for (let i = 0; i < delta; i += 1) missing.push(key);
  }
  const extra = [];
  for (const [key, n] of counterEntriesSorted(actualCounts)) {
    const delta = n - counterGet(expectedCounts, key);
    for (let i = 0; i < delta; i += 1) extra.push(key);
  }
  if (missing.length > 0 || extra.length > 0) {
    missing.sort();
    extra.sort();
    addError(errs, `${label}: missing=${pyList(missing)}, extra=${pyList(extra)}`);
  }
}

// Strict JSON parser that refuses duplicate object keys at any nesting level.
// JSON.parse() silently keeps the last duplicate key, which would let a
// classification or baseline file carry the same scenario twice unnoticed.
export function parseJsonStrict(text, dupPrefix = 'document') {
  const n = text.length;
  let pos = 0;

  function skipWs() {
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function location(idx) {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < idx && i < n; i += 1) {
      if (text.charCodeAt(i) === 0x0a) {
        line += 1;
        lineStart = i + 1;
      }
    }
    return `line ${line} column ${idx - lineStart + 1} (char ${idx})`;
  }

  function syntaxError(msg, idx = pos) {
    throw new Bad(`${msg}: ${location(idx)}`);
  }

  function parseString() {
    const start = pos;
    pos += 1; // opening quote
    let out = '';
    while (pos < n) {
      const ch = text[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === '\\') {
        pos += 1;
        if (pos >= n) syntaxError('Unterminated string starting at', start);
        const esc = text[pos];
        if (esc === '"' || esc === '\\' || esc === '/') {
          out += esc;
          pos += 1;
        } else if (esc === 'b') {
          out += '\b';
          pos += 1;
        } else if (esc === 'f') {
          out += '\f';
          pos += 1;
        } else if (esc === 'n') {
          out += '\n';
          pos += 1;
        } else if (esc === 'r') {
          out += '\r';
          pos += 1;
        } else if (esc === 't') {
          out += '\t';
          pos += 1;
        } else if (esc === 'u') {
          const hex = text.slice(pos + 1, pos + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            syntaxError('Invalid \\uXXXX escape', pos - 1);
          }
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 5;
        } else {
          syntaxError('Invalid \\escape', pos - 1);
        }
      } else if (text.charCodeAt(pos) < 0x20) {
        syntaxError('Invalid control character at', pos);
      } else {
        out += ch;
        pos += 1;
      }
    }
    syntaxError('Unterminated string starting at', start);
  }

  function parseNumber() {
    const start = pos;
    if (text[pos] === '-') pos += 1;
    if (pos >= n || text[pos] < '0' || text[pos] > '9') {
      syntaxError('Expecting value', start);
    }
    if (text[pos] === '0') {
      pos += 1;
    } else {
      while (pos < n && text[pos] >= '0' && text[pos] <= '9') pos += 1;
    }
    if (pos < n && text[pos] === '.') {
      pos += 1;
      const d = pos;
      while (pos < n && text[pos] >= '0' && text[pos] <= '9') pos += 1;
      if (pos === d) syntaxError('Expecting value', pos);
    }
    if (pos < n && (text[pos] === 'e' || text[pos] === 'E')) {
      pos += 1;
      if (pos < n && (text[pos] === '+' || text[pos] === '-')) pos += 1;
      const d = pos;
      while (pos < n && text[pos] >= '0' && text[pos] <= '9') pos += 1;
      if (pos === d) syntaxError('Expecting value', pos);
    }
    return Number(text.slice(start, pos));
  }

  function parseArray() {
    pos += 1; // '['
    skipWs();
    const arr = [];
    if (pos < n && text[pos] === ']') {
      pos += 1;
      return arr;
    }
    while (true) {
      skipWs();
      if (pos >= n) syntaxError('Expecting value', pos);
      arr.push(parseValue());
      skipWs();
      if (pos >= n) syntaxError("Expecting ',' delimiter", pos);
      if (text[pos] === ']') {
        pos += 1;
        return arr;
      }
      if (text[pos] !== ',') syntaxError("Expecting ',' delimiter", pos);
      pos += 1;
      skipWs();
      if (pos < n && text[pos] === ']') {
        syntaxError('Illegal trailing comma before end of array', pos - 1);
      }
    }
  }

  function parseObject() {
    pos += 1; // '{'
    skipWs();
    const obj = Object.create(null);
    const seen = new Set();
    if (pos < n && text[pos] === '}') {
      pos += 1;
      return { ...obj };
    }
    while (true) {
      skipWs();
      if (pos >= n || text[pos] !== '"') {
        syntaxError('Expecting property name enclosed in double quotes', pos);
      }
      const key = parseString();
      if (seen.has(key)) {
        throw new Bad(`duplicate ${dupPrefix} key: ${key}`);
      }
      seen.add(key);
      skipWs();
      if (pos >= n || text[pos] !== ':') {
        syntaxError("Expecting ':' delimiter", pos);
      }
      pos += 1;
      skipWs();
      obj[key] = parseValue();
      skipWs();
      if (pos >= n) syntaxError("Expecting ',' delimiter", pos);
      if (text[pos] === '}') {
        pos += 1;
        return { ...obj };
      }
      if (text[pos] !== ',') syntaxError("Expecting ',' delimiter", pos);
      pos += 1;
      skipWs();
      if (pos < n && text[pos] === '}') {
        syntaxError('Illegal trailing comma before end of object', pos - 1);
      }
    }
  }

  function parseValue() {
    skipWs();
    if (pos >= n) syntaxError('Expecting value', pos);
    const ch = text[pos];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (ch === 'f' && text.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (ch === 'n' && text.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    syntaxError('Expecting value', pos);
  }

  const value = parseValue();
  skipWs();
  if (pos < n) {
    syntaxError('Extra data', pos);
  }
  return value;
}

export function readJson(filePath, { dupPrefix = 'document' } = {}) {
  const res = readFileSafe(filePath);
  if (!res.ok) throw new Bad(res.error);
  return parseJsonStrict(res.value, dupPrefix);
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function readChecks(filePath) {
  const json = readJson(filePath, { dupPrefix: 'check' });
  if (!Array.isArray(json) || json.length === 0) {
    throw new Bad('checks.json is empty or not an array');
  }
  const checks = json.map((item) => {
    if (!isPlainObject(item)) {
      throw new Bad('unknown check status or invalid check object');
    }
    const status = typeof item.status === 'string' ? item.status : null;
    const id = typeof item.id === 'string' ? item.id : null;
    if (!status || !CHECK_STATUSES.includes(status) || !id) {
      throw new Bad('unknown check status or invalid check object');
    }
    return {
      id,
      status,
      errorMessage: typeof item.errorMessage === 'string' ? item.errorMessage : null,
      json: item,
    };
  });
  const failed = checks
    .filter((c) => FAILING_STATUSES.includes(c.status))
    .map((c) => c.id);
  const failedCounts = counter(failed);
  for (const [, count] of failedCounts) {
    if (count !== 1) throw new Bad('duplicate failed check IDs');
  }
  let result = 'skipped';
  if (failed.length > 0) result = 'fail';
  else if (checks.some((c) => c.status === 'SUCCESS')) result = 'pass';
  return { checks, failed, result };
}

export function pyCompact(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (ch) => {
      return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });
  }
  if (Array.isArray(value)) {
    return `[${value.map(pyCompact).join(', ')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${pyCompact(k)}: ${pyCompact(value[k])}`).join(', ')}}`;
  }
  return 'null';
}

export function observedEvidence(check) {
  if (check.errorMessage && check.errorMessage !== '') {
    return `${check.status}: ${check.errorMessage}`;
  }
  return pyCompact(check.json);
}

export function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = sortJson(value[k]);
    }
    return out;
  }
  return value;
}

export function writeReport(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = `${JSON.stringify(sortJson(json), null, 2)}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

export function relativePath(base, target) {
  if (base && target.startsWith(`${base}/`)) {
    return target.slice(base.length + 1);
  }
  return target;
}

export function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function listDirs(dirPath) {
  try {
    const names = fs.readdirSync(dirPath);
    return {
      ok: true,
      value: names.filter((name) => dirExists(path.join(dirPath, name))),
    };
  } catch {
    return { ok: false, value: [] };
  }
}

export function parseStrictInt(text) {
  if (!/^[+-]?\d+$/.test(text)) return null;
  const num = Number.parseInt(text, 10);
  return Number.isSafeInteger(num) ? num : null;
}

export function parseArgs(program, spec, argv = process.argv.slice(2)) {
  const known = new Map(spec);
  const parsed = new Map();
  const usageError = (msg) => {
    process.stderr.write(`${program}: error: ${msg}\n`);
    process.exit(2);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith('--')) {
      usageError(`unrecognized arguments: ${flag}`);
    }
    const key = flag.slice(2).replace(/-/g, '_');
    if (!known.has(key)) {
      usageError(`unrecognized arguments: ${flag}`);
    }
    if (i + 1 >= argv.length) {
      usageError(`argument ${flag}: expected one argument`);
    }
    parsed.set(key, argv[i + 1]);
    i += 1;
  }
  const missing = [];
  for (const [key, required] of spec) {
    if (required && !parsed.has(key)) {
      missing.push(`--${key.replace(/_/g, '-')}`);
    }
  }
  if (missing.length > 0) {
    usageError(`the following arguments are required: ${missing.join(', ')}`);
  }
  return parsed;
}
