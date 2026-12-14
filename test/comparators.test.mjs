import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareApplication } from '../src/compare_application.mjs';
import { comparePending, compareRequired } from '../src/compare_results.mjs';

function writeRunFixture(dir, { runnerVersion = '0.2.0-alpha.11', exitCode = '0', checkStatus = 'SUCCESS', extraScenario = false } = {}) {
  const results = path.join(dir, 'results');
  fs.mkdirSync(results, { recursive: true });

  const meta = {
    'run-date-utc.txt': '2026-07-28T00:00:00Z\n',
    'server-commit.txt': 'deadbeef\n',
    'runner-version.txt': `${runnerVersion}\n`,
    'node-version.txt': 'v22.24.0\n',
    'npm-version.txt': '10.9.9\n',
    'runner-command.txt': 'conformance server\n',
    'required-command.txt': 'conformance server\n',
    'server-identity.txt': 'test-server\n',
    'working-tree-status.txt': '',
  };
  for (const [k, v] of Object.entries(meta)) {
    fs.writeFileSync(path.join(dir, k), v);
  }

  const manifest = path.join(dir, 'manifest.txt');
  fs.writeFileSync(manifest, 'tools-list\n');

  const listOutput = path.join(dir, 'runner-list.stdout');
  fs.writeFileSync(
    listOutput,
    [
      'Server scenarios (test against a server):',
      '  - tools-list',
      'Client scenarios:',
      'Run and reported, but never scored:',
      '  - unscored-one [server]',
    ].join('\n'),
  );

  const stdout = path.join(dir, 'runner.stdout');
  const lines = [
    '=== Running scenario: tools-list ===',
    '=== Running scenario: unscored-one ===',
    ...(extraScenario ? ['=== Running scenario: surprise ==='] : []),
    '=== SUMMARY ===',
  ];
  fs.writeFileSync(stdout, `${lines.join('\n')}\n`);

  const exitFile = path.join(dir, 'runner.exit-code');
  fs.writeFileSync(exitFile, `${exitCode}\n`);

  const s1 = path.join(results, 'server-tools-list-2026-07-28T00-00-00-001Z');
  fs.mkdirSync(s1, { recursive: true });
  fs.writeFileSync(
    path.join(s1, 'checks.json'),
    JSON.stringify([{ id: 'tools-list-ok', status: checkStatus }]),
  );

  const u1 = path.join(results, 'server-unscored-one-2026-07-28T00-00-00-002Z');
  fs.mkdirSync(u1, { recursive: true });
  fs.writeFileSync(
    path.join(u1, 'checks.json'),
    JSON.stringify([{ id: 'unscored-ok', status: 'SUCCESS' }]),
  );

  return { manifest, listOutput, results, stdout, exitFile };
}

function writeClassification(dir, { runnerVersion = '0.2.0-alpha.11' } = {}) {
  const file = path.join(dir, 'classification.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      runner: { version: runnerVersion },
      classes: { applicable: 'Applies to this server' },
      scenarios: {
        'tools-list': {
          class: 'applicable',
          reason: 'Server exposes tools',
          checks: {
            'tools-list-ok': { class: 'applicable', expect: 'SUCCESS' },
          },
        },
      },
      unscored: {
        'unscored-one': {
          class: 'applicable',
          reason: 'Unscored check passes',
          checks: {
            'unscored-ok': { class: 'applicable', expect: 'SUCCESS' },
          },
        },
      },
    }),
  );
  return file;
}

test('compareApplication passes when all applicable checks match', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-app-pass-'));
  try {
    const f = writeRunFixture(dir);
    const classification = writeClassification(dir);
    const report = path.join(dir, 'report.json');
    const res = compareApplication({
      manifest: f.manifest,
      classification,
      results: f.results,
      stdout: f.stdout,
      exitCode: f.exitFile,
      listOutput: f.listOutput,
      report,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.gate, 'pass');
    assert.equal(res.report.applicable_check_total, 2);
    assert.ok(fs.existsSync(report));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compareApplication fails on runner version drift or failed applicable check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-app-fail-'));
  try {
    const f = writeRunFixture(dir, { runnerVersion: '9.9.9', checkStatus: 'FAILURE', exitCode: '1' });
    const classification = writeClassification(dir);
    const report = path.join(dir, 'report.json');
    const res = compareApplication({
      manifest: f.manifest,
      classification,
      results: f.results,
      stdout: f.stdout,
      exitCode: f.exitFile,
      listOutput: f.listOutput,
      report,
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.report.gate, 'fail');
    assert.ok(res.errors.some((e) => e.includes('runner version changed')));
    assert.ok(res.errors.some((e) => e.includes('applicable checks failed')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compareRequired passes with matching baseline and fails on stale baseline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-req-'));
  try {
    const f = writeRunFixture(dir, { checkStatus: 'FAILURE', exitCode: '1' });
    const baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(
      baseline,
      JSON.stringify({
        expected_failures: {
          'tools-list': {
            checks: {
              'tools-list-ok': { cause: 'fixture_gap', reason: 'known gap' },
            },
          },
        },
      }),
    );
    const report = path.join(dir, 'required-report.json');
    const res = compareRequired({
      manifest: f.manifest,
      results: f.results,
      stdout: f.stdout,
      exitCode: f.exitFile,
      listOutput: f.listOutput,
      baseline,
      report,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.gate, 'pass');

    // Now make the check pass -> stale baseline entry must fail closed!
    const f2 = writeRunFixture(dir, { checkStatus: 'SUCCESS', exitCode: '0' });
    const res2 = compareRequired({
      manifest: f2.manifest,
      results: f2.results,
      stdout: f2.stdout,
      exitCode: f2.exitFile,
      listOutput: f2.listOutput,
      baseline,
      report,
    });
    assert.equal(res2.exitCode, 1);
    assert.ok(res2.errors.some((e) => e.includes('stale baseline entry: tools-list')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('comparePending passes for empty pending manifest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pend-'));
  try {
    const manifest = path.join(dir, 'pending.txt');
    fs.writeFileSync(manifest, '');
    const results = path.join(dir, 'pending');
    fs.mkdirSync(results, { recursive: true });
    const report = path.join(dir, 'pending-report.json');
    const res = comparePending({ manifest, results, report });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.gate, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
