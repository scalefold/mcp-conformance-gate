import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  Bad,
  createErrors,
  exact,
  executedScenarios,
  ids,
  multisetDiff,
  observedEvidence,
  parseJsonStrict,
  readChecks,
  runnerList,
  runnerUnscored,
  scenarioOfResultDir,
  splitLines,
} from '../src/compare_common.mjs';
import { checkManifest } from '../src/manifest_check.mjs';
import { checkReadinessFile } from '../src/readiness_check.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gate-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('splitLines matches Python str.splitlines()', () => {
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\r\nb\r\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\nb'), ['a', 'b']);
});

test('parseJsonStrict parses valid JSON and rejects duplicate keys', () => {
  assert.deepEqual(parseJsonStrict('{"a": 1, "b": [true, null, "hi"]}'), {
    a: 1,
    b: [true, null, 'hi'],
  });
  assert.throws(
    () => parseJsonStrict('{"a": 1, "a": 2}', 'classification'),
    (err) => err instanceof Bad && err.message === 'duplicate classification key: a',
  );
  assert.throws(
    () => parseJsonStrict('{"outer": {"x": 1, "x": 2}}', 'baseline'),
    (err) => err instanceof Bad && err.message === 'duplicate baseline key: x',
  );
  assert.throws(() => parseJsonStrict('{"a": 1,}'), Bad);
});

test('ids parses manifest and rejects duplicates or empty', () => {
  withTempDir((dir) => {
    const f = path.join(dir, 'm.txt');
    fs.writeFileSync(f, '# comment\n\n  tools-list \nserver-stateless\n');
    assert.deepEqual(ids(f), ['tools-list', 'server-stateless']);

    const dup = path.join(dir, 'dup.txt');
    fs.writeFileSync(dup, 'tools-list\ntools-list\n');
    assert.throws(() => ids(dup), Bad);

    const empty = path.join(dir, 'empty.txt');
    fs.writeFileSync(empty, '# only comments\n\n');
    assert.throws(() => ids(empty), Bad);
    assert.deepEqual(ids(empty, { allowEmpty: true }), []);
  });
});

test('runnerList and runnerUnscored parse official runner output and fail closed on truncation', () => {
  const sample = [
    'Server scenarios (test against a server):',
    '  - server-stateless',
    '  - tools-list  ',
    '',
    'Client scenarios (test against a client):',
    '  - client-only',
    '',
    'Run and reported, but never scored:',
    '  - experimental-server [server]',
    '  - experimental-client [client]',
  ].join('\n');

  assert.deepEqual(runnerList(sample), ['server-stateless', 'tools-list']);
  assert.deepEqual(runnerUnscored(sample), ['experimental-server']);

  const truncated = [
    'Server scenarios (test against a server):',
    '  - server-stateless',
  ].join('\n');
  assert.throws(() => runnerList(truncated), Bad);
});

test('scenarioOfResultDir handles dashed scenario names', () => {
  assert.equal(
    scenarioOfResultDir('server-tools-call-simple-text-2026-07-28T12-34-56-123Z'),
    'tools-call-simple-text',
  );
  assert.equal(scenarioOfResultDir('client-foo-2026-07-28T12-34-56-123Z'), null);
  assert.equal(scenarioOfResultDir('random-dir'), null);
});

test('executedScenarios extracts scenario names', () => {
  const out = '=== Running scenario: tools-list ===\nnoise\n=== Running scenario: server-stateless ===\n';
  assert.deepEqual(executedScenarios(out), ['tools-list', 'server-stateless']);
});

test('exact and multisetDiff report missing, extra, and duplicates', () => {
  const errs = createErrors();
  exact('test', ['a', 'a', 'c'], ['a', 'b'], errs);
  assert.equal(errs.lines.length, 1);
  assert.match(errs.lines[0], /missing=\['b'\], extra=\['c'\], duplicates=\['a'\]/);

  const mErrs = createErrors();
  multisetDiff('checks', ['x', 'y'], ['x', 'x', 'z'], mErrs);
  assert.equal(mErrs.lines.length, 1);
  assert.match(mErrs.lines[0], /missing=\['x', 'z'\], extra=\['y'\]/);
});

test('readChecks and observedEvidence validate check arrays', () => {
  withTempDir((dir) => {
    const okFile = path.join(dir, 'checks.json');
    fs.writeFileSync(
      okFile,
      JSON.stringify([
        { id: 'c1', status: 'SUCCESS' },
        { id: 'c2', status: 'FAILURE', errorMessage: 'boom' },
      ]),
    );
    const run = readChecks(okFile);
    assert.equal(run.result, 'fail');
    assert.deepEqual(run.failed, ['c2']);
    assert.equal(observedEvidence(run.checks[1]), 'FAILURE: boom');

    const dupFail = path.join(dir, 'dup.json');
    fs.writeFileSync(
      dupFail,
      JSON.stringify([
        { id: 'c1', status: 'FAILURE' },
        { id: 'c1', status: 'WARNING' },
      ]),
    );
    assert.throws(() => readChecks(dupFail), /duplicate failed check IDs/);
  });
});

test('checkReadinessFile accepts valid JSON-RPC 2.0 readiness response only', () => {
  withTempDir((dir) => {
    const ok = path.join(dir, 'ok.json');
    fs.writeFileSync(ok, JSON.stringify({ jsonrpc: '2.0', id: 'readiness', result: {} }));
    assert.equal(checkReadinessFile(ok), true);

    const errResp = path.join(dir, 'err.json');
    fs.writeFileSync(errResp, JSON.stringify({ jsonrpc: '2.0', id: 'readiness', error: { code: -32601 } }));
    assert.equal(checkReadinessFile(errResp), false);

    const wrongId = path.join(dir, 'wrong.json');
    fs.writeFileSync(wrongId, JSON.stringify({ jsonrpc: '2.0', id: 'other', result: {} }));
    assert.equal(checkReadinessFile(wrongId), false);

    assert.equal(checkReadinessFile(path.join(dir, 'missing.json')), false);
  });
});

test('checkManifest passes on exact match and fails on drift', () => {
  withTempDir((dir) => {
    const manifest = path.join(dir, 'manifest.txt');
    const listOut = path.join(dir, 'list.stdout');
    fs.writeFileSync(manifest, 'tools-list\nserver-stateless\n');
    fs.writeFileSync(
      listOut,
      'Server scenarios (test against a server):\n  - tools-list\n  - server-stateless\nClient scenarios:\n',
    );
    assert.deepEqual(checkManifest(manifest, listOut).lines, []);

    fs.writeFileSync(
      listOut,
      'Server scenarios (test against a server):\n  - tools-list\n  - new-scenario\nClient scenarios:\n',
    );
    const errs = checkManifest(manifest, listOut);
    assert.equal(errs.lines.length, 1);
    assert.match(errs.lines[0], /missing=\['server-stateless'\], extra=\['new-scenario'\]/);
  });
});
