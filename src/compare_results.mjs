#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Bad,
  addError,
  counter,
  counterGet,
  counterToObject,
  createErrors,
  dirExists,
  exact,
  executedScenarios,
  hasErrors,
  ids,
  isPlainObject,
  listDirs,
  observedEvidence,
  parseArgs,
  parseStrictInt,
  readChecks,
  readFileSafe,
  readJson,
  readStripped,
  relativePath,
  runnerList,
  runnerUnscored,
  scenarioOfResultDir,
  splitLines,
  writeReport,
} from './compare_common.mjs';

const CAUSES = [
  'sdk_protocol_defect',
  'fixture_gap',
  'runner_issue',
  'unsupported_feature',
  'unresolved',
];

function pyTruthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return true;
}

function readExitCode(filePath) {
  const res = readStripped(filePath);
  if (!res.ok) return { kind: 'error', message: res.error };
  const code = parseStrictInt(res.value);
  if (code === null) {
    return {
      kind: 'bad',
      message: `invalid literal for int() with base 10: '${res.value}'`,
    };
  }
  return { kind: 'code', code };
}

function evidenceMap(checks, failed) {
  const failedSet = new Set(failed);
  const map = new Map();
  for (const chk of checks) {
    if (failedSet.has(chk.id)) {
      map.set(chk.id, observedEvidence(chk));
    }
  }
  return map;
}

function loadBaseline(filePath, manifest, errs) {
  if (!filePath) return {};
  try {
    const doc = readJson(filePath, { dupPrefix: 'baseline' });
    if (!isPlainObject(doc) || !('expected_failures' in doc)) {
      throw new Bad("'expected_failures'");
    }
    if (!isPlainObject(doc.expected_failures)) {
      throw new Bad('expected_failures must be an object');
    }
    const manifestSet = new Set(manifest);
    const entries = doc.expected_failures;
    for (const [scenario, entry] of Object.entries(entries)) {
      if (!manifestSet.has(scenario)) {
        addError(errs, `baseline unknown scenario: ${scenario}`);
      }
      const checks = isPlainObject(entry) ? entry.checks : null;
      if (!isPlainObject(checks) || Object.keys(checks).length === 0) {
        addError(errs, `baseline missing checks map: ${scenario}`);
        continue;
      }
      for (const [checkId, cls] of Object.entries(checks)) {
        const label = `${scenario}/${checkId}`;
        if (checkId === '') addError(errs, `baseline invalid check ID: ${label}`);
        const cause = isPlainObject(cls) && typeof cls.cause === 'string' ? cls.cause : null;
        if (!cause || !CAUSES.includes(cause)) {
          addError(errs, `baseline invalid cause: ${label}`);
          continue;
        }
        const reason = typeof cls.reason === 'string' ? cls.reason : null;
        if (!reason || reason.trim() === '') {
          addError(errs, `baseline missing reason: ${label}`);
        }
        if (cause === 'unresolved') {
          const ev = typeof cls.evidence === 'string' ? cls.evidence : null;
          if (!ev || ev.trim() === '') {
            addError(errs, `unresolved baseline check needs specific evidence: ${label}`);
          }
        }
      }
    }
    return entries;
  } catch (err) {
    if (err instanceof Bad) {
      addError(errs, `baseline parser error: ${err.message}`);
      return {};
    }
    throw err;
  }
}

export function comparePending(opts) {
  const {
    manifest,
    results: base,
    report: reportPath,
    pendingClassifications: pendingClassificationsPath,
  } = opts;
  const errs = createErrors();
  const expected = ids(manifest, { allowEmpty: true });
  const expectedSet = new Set(expected);
  const scenarios = {};
  let classifications = {};

  if (pendingClassificationsPath) {
    try {
      const doc = readJson(pendingClassificationsPath);
      if (isPlainObject(doc)) {
        classifications = doc;
      } else {
        addError(
          errs,
          'pending classifications unavailable or malformed: pending classifications must be an object',
        );
      }
    } catch (err) {
      if (err instanceof Bad) {
        addError(errs, `pending classifications unavailable or malformed: ${err.message}`);
      } else {
        throw err;
      }
    }
  }

  for (const scenario of Object.keys(classifications)
    .filter((s) => !expectedSet.has(s))
    .sort()) {
    addError(errs, `stale pending classification scenario: ${scenario}`);
  }

  if (!dirExists(base)) {
    addError(errs, `pending result directory missing: ${base}`);
  } else {
    const dirsRes = listDirs(base);
    exact('pending scenario directories', dirsRes.ok ? dirsRes.value : [], expected, errs);
  }

  for (const scenario of expected) {
    const entry = {
      result: 'inconclusive',
      cause: 'unresolved',
      runner_exit_code: null,
      checks_path: null,
    };
    scenarios[scenario] = entry;
    let runnerOk = true;

    const exitRes = readExitCode(path.join(base, `${scenario}.exit-code`));
    if (exitRes.kind === 'code') {
      entry.runner_exit_code = exitRes.code;
      if (exitRes.code !== 0 && exitRes.code !== 1) {
        addError(errs, `pending runner crash or timeout: ${scenario}: exit ${exitRes.code}`);
        runnerOk = false;
      }
    } else {
      addError(errs, `pending runner exit missing: ${scenario}: ${exitRes.message}`);
      runnerOk = false;
    }

    const stdoutRes = readFileSafe(path.join(base, `${scenario}.stdout`));
    if (stdoutRes.ok) {
      if (!stdoutRes.value.includes(`Running client scenario '${scenario}'`)) {
        addError(errs, `pending runner output malformed: ${scenario}`);
        runnerOk = false;
      }
    } else {
      addError(errs, `pending runner stdout missing: ${scenario}: ${stdoutRes.error}`);
      runnerOk = false;
    }

    const scenarioDir = path.join(base, scenario);
    const paths = dirExists(scenarioDir)
      ? listDirs(scenarioDir).value.map((name) => path.join(scenarioDir, name))
      : [];
    const matching = paths.filter((p) => scenarioOfResultDir(path.basename(p)) === scenario);

    if (paths.length !== 1 || matching.length !== 1) {
      entry.reason = 'result directory missing, duplicate, or unexpected';
      addError(errs, `pending result directories missing, duplicate or unexpected: ${scenario}`);
    } else {
      const checksPath = path.join(matching[0], 'checks.json');
      entry.checks_path = relativePath(path.dirname(base), checksPath);
      try {
        const run = readChecks(checksPath);
        entry.result = run.result;
        if (run.result !== 'skipped') delete entry.cause;
        entry.failed_check_ids = run.failed;
        entry.check_counts = counterToObject(counter(run.checks.map((c) => c.status)));
        const known = isPlainObject(classifications[scenario]) ? classifications[scenario] : null;
        if (known) {
          const observedIds = new Set(run.checks.map((c) => c.id));
          for (const checkId of Object.keys(known)
            .filter((id) => !observedIds.has(id))
            .sort()) {
            addError(errs, `stale pending classification check: ${scenario}/${checkId}`);
          }
        }
        const ev = evidenceMap(run.checks, run.failed);
        entry.failed_checks = {};
        for (const checkId of run.failed) {
          const reason = known && typeof known[checkId] === 'string' ? known[checkId] : null;
          if (reason && reason.trim() !== '') {
            entry.failed_checks[checkId] = { cause: 'fixture_gap', reason };
          } else {
            entry.failed_checks[checkId] = {
              cause: 'unresolved',
              reason: 'New unscored failure has not been triaged',
              evidence: ev.get(checkId) ?? '',
            };
          }
        }
      } catch (err) {
        if (err instanceof Bad) {
          entry.reason = err.message;
          addError(errs, `pending checks unavailable or malformed: ${scenario}: ${err.message}`);
        } else {
          throw err;
        }
      }

      if (!runnerOk) {
        entry.result = 'inconclusive';
        entry.cause = 'unresolved';
        entry.reason = 'runner execution or output failed; see the scenario stdout and exit code';
        entry.stdout_path = path.join(base, `${scenario}.stdout`);
      }
    }
  }

  const gate = hasErrors(errs) ? 'fail' : 'pass';
  const reportDoc = {
    mode: 'pending',
    scored: false,
    scenarios,
    errors: errs.lines,
    gate,
  };
  writeReport(reportPath, reportDoc);
  const summary = `pending (unscored): gate=${gate}; report=${reportPath}`;
  return { exitCode: hasErrors(errs) ? 1 : 0, summary, errors: errs.lines, report: reportDoc };
}

export function compareRequired(opts) {
  const {
    manifest,
    results,
    stdout: stdoutPath,
    exitCode: exitCodePath,
    report: reportPath,
    listOutput = null,
    baseline: baselinePath = null,
    mode = 'required',
  } = opts;

  const errs = createErrors();
  const expected = ids(manifest);
  const artifactRoot = path.dirname(results);
  const runMeta = {};
  let metadataOk = true;

  for (const [key, filename] of [
    ['date_utc', 'run-date-utc.txt'],
    ['server_commit', 'server-commit.txt'],
    ['runner_version', 'runner-version.txt'],
    ['node_version', 'node-version.txt'],
    ['npm_version', 'npm-version.txt'],
    ['command', 'required-command.txt'],
  ]) {
    const res = readStripped(path.join(artifactRoot, filename));
    if (res.ok) {
      runMeta[key] = res.value;
    } else if (listOutput) {
      addError(errs, `run metadata missing (${filename}): ${res.error}`);
      metadataOk = false;
    }
  }

  const statusPath = path.join(artifactRoot, 'working-tree-status.txt');
  runMeta.working_tree_status_path = statusPath;
  const statusRes = readFileSafe(statusPath);
  if (statusRes.ok) {
    const lines = splitLines(statusRes.value);
    runMeta.working_tree_clean = lines.length === 0;
    runMeta.working_tree_status_count = lines.length;
  } else {
    runMeta.working_tree_clean = null;
    runMeta.working_tree_status_count = null;
    if (listOutput) {
      addError(errs, `run metadata missing (working-tree-status.txt): ${statusRes.error}`);
      metadataOk = false;
    }
  }

  let unscored = [];
  let runnerOk = metadataOk;

  if (listOutput) {
    const listRes = readFileSafe(listOutput);
    if (!listRes.ok) {
      addError(errs, `runner list parser error: ${listRes.error}`);
      runnerOk = false;
    } else {
      try {
        const before = errs.lines.length;
        exact('official list', runnerList(listRes.value), expected, errs);
        unscored = runnerUnscored(listRes.value);
        const expectedSet = new Set(expected);
        if (
          unscored.length !== new Set(unscored).size ||
          unscored.some((s) => expectedSet.has(s))
        ) {
          addError(errs, 'official unscored list contains duplicate or required IDs');
        }
        if (errs.lines.length !== before) runnerOk = false;
      } catch (err) {
        if (err instanceof Bad) {
          addError(errs, `runner list parser error: ${err.message}`);
          runnerOk = false;
        } else {
          throw err;
        }
      }
    }
  }

  const stdoutRes = readFileSafe(stdoutPath);
  if (!stdoutRes.ok) {
    addError(errs, `runner stdout missing: ${stdoutRes.error}`);
    runnerOk = false;
  } else {
    const before = errs.lines.length;
    exact('executed scenarios', executedScenarios(stdoutRes.value), [...expected, ...unscored], errs);
    if (errs.lines.length !== before) runnerOk = false;
    if (!stdoutRes.value.includes('=== SUMMARY ===')) {
      addError(errs, 'runner summary missing');
      runnerOk = false;
    }
  }

  let runnerExitCode = null;
  const exitRes = readExitCode(exitCodePath);
  if (exitRes.kind === 'code') {
    runnerExitCode = exitRes.code;
    if (exitRes.code !== 0 && exitRes.code !== 1) {
      addError(errs, `runner crashed or timed out: exit ${exitRes.code}`);
      runnerOk = false;
    }
  } else {
    addError(errs, `runner exit code missing: ${exitRes.message}`);
    runnerOk = false;
  }

  const found = new Map();
  const foundOrder = [];
  if (!dirExists(results)) {
    addError(errs, `runner result directory missing: ${results}`);
  } else {
    const dirsRes = listDirs(results);
    for (const name of dirsRes.ok ? dirsRes.value : []) {
      const scenario = scenarioOfResultDir(name);
      if (!scenario) {
        addError(errs, `unrecognized result directory: ${name}`);
      } else {
        if (!found.has(scenario)) {
          foundOrder.push(scenario);
          found.set(scenario, []);
        }
        found.get(scenario).push(path.join(results, name));
      }
    }
    exact('result directories', foundOrder, [...expected, ...unscored], errs);
    for (const scenario of foundOrder) {
      const paths = found.get(scenario) ?? [];
      if (paths.length !== 1) {
        addError(errs, `duplicate result directory for ${scenario}: ${paths.length}`);
      }
    }
  }

  const baseline = mode === 'required' ? loadBaseline(baselinePath, expected, errs) : {};

  const unscoredEntries = {};
  for (const scenario of unscored) {
    const paths = found.get(scenario) ?? [];
    const outcome = { result: 'inconclusive', checks_path: null };
    unscoredEntries[scenario] = outcome;
    if (paths.length !== 1) {
      addError(errs, `unscored missing or duplicate result directory: ${scenario}`);
    } else {
      const checksPath = path.join(paths[0], 'checks.json');
      outcome.checks_path = relativePath(artifactRoot, checksPath);
      try {
        const run = readChecks(checksPath);
        outcome.result = run.result;
        outcome.failed_check_ids = run.failed;
        outcome.check_counts = counterToObject(counter(run.checks.map((c) => c.status)));
      } catch (err) {
        if (err instanceof Bad) {
          outcome.reason = err.message;
          addError(errs, `unscored checks unavailable or malformed: ${scenario}: ${err.message}`);
        } else {
          throw err;
        }
      }
    }
  }

  const scenarios = {};
  for (const scenario of expected) {
    const paths = found.get(scenario) ?? [];
    const entry = {
      result: 'inconclusive',
      cause: 'unresolved',
      checks_path: null,
      failed_checks: {},
    };
    scenarios[scenario] = entry;
    if (paths.length !== 1) {
      entry.reason = 'missing or duplicate result directory';
      addError(errs, `inconclusive: ${scenario}: missing or duplicate result directory`);
    } else {
      const checksPath = path.join(paths[0], 'checks.json');
      entry.checks_path = relativePath(artifactRoot, checksPath);
      try {
        const run = readChecks(checksPath);
        entry.failed_check_ids = run.failed;
        entry.check_counts = counterToObject(counter(run.checks.map((c) => c.status)));
        const ev = evidenceMap(run.checks, run.failed);
        entry.result = run.result;
        if (run.result === 'skipped') {
          entry.result = 'inconclusive';
          entry.reason = 'all checks skipped';
          addError(errs, `inconclusive: ${scenario}: all checks skipped`);
        } else {
          delete entry.cause;
        }
        if (mode === 'required') {
          const prior = baseline[scenario];
          if (run.result === 'fail') {
            if (pyTruthy(prior)) {
              const priorChecks = isPlainObject(prior) ? prior.checks : null;
              if (isPlainObject(priorChecks)) {
                const priorIds = [...new Set(Object.keys(priorChecks))].sort();
                const failedIds = [...new Set(run.failed)].sort();
                if (
                  priorIds.length !== failedIds.length ||
                  priorIds.some((id, idx) => id !== failedIds[idx])
                ) {
                  addError(errs, `baseline failed check IDs changed: ${scenario}`);
                }
                const selected = {};
                for (const checkId of run.failed) {
                  if (checkId in priorChecks) {
                    selected[checkId] = priorChecks[checkId];
                  }
                }
                entry.failed_checks = selected;
              } else {
                addError(errs, `baseline failed check IDs changed: ${scenario}`);
              }
            } else {
              addError(errs, `unexpected failure: ${scenario}`);
            }
            for (const checkId of run.failed) {
              if (!(checkId in entry.failed_checks)) {
                entry.failed_checks[checkId] = {
                  cause: 'unresolved',
                  reason: 'New required failure has not been triaged',
                  evidence: ev.get(checkId) ?? '',
                };
              }
            }
          } else if (pyTruthy(prior)) {
            addError(errs, `stale baseline entry: ${scenario}`);
          }
        }
      } catch (err) {
        if (err instanceof Bad) {
          const reason = `checks.json unavailable or malformed: ${err.message}`;
          entry.reason = reason;
          addError(errs, `inconclusive: ${scenario}: ${reason}`);
        } else {
          throw err;
        }
      }
    }
  }

  if (!runnerOk) {
    for (const entry of Object.values(scenarios)) {
      entry.result = 'inconclusive';
      entry.cause = 'unresolved';
      entry.reason = 'required runner execution or output parsing failed';
      entry.stdout_path = stdoutPath;
    }
  }

  const counts = counter(Object.values(scenarios).map((e) => e.result ?? ''));
  const countsObj = {
    pass: counterGet(counts, 'pass'),
    fail: counterGet(counts, 'fail'),
    inconclusive: counterGet(counts, 'inconclusive'),
  };

  if (runnerExitCode === 1 && countsObj.fail === 0) {
    addError(errs, 'runner exit 1 without required scenario failure');
  }

  const gate = hasErrors(errs) ? 'fail' : 'pass';
  const reportDoc = {
    mode,
    manifest,
    scenarios,
    errors: errs.lines,
    run: runMeta,
    unscored_scenarios: unscoredEntries,
    counts: countsObj,
    required_execution_count: expected.length,
    unscored_execution_count: unscored.length,
    gate,
    ...(runnerExitCode !== null ? { runner_exit_code: runnerExitCode } : {}),
  };

  writeReport(reportPath, reportDoc);
  const summary = `${mode}: {'pass': ${countsObj.pass}, 'fail': ${countsObj.fail}, 'inconclusive': ${countsObj.inconclusive}}; gate=${gate}; report=${reportPath}`;
  return { exitCode: hasErrors(errs) ? 1 : 0, summary, errors: errs.lines, report: reportDoc };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const program = path.basename(process.argv[1]);
  const args = parseArgs(program, [
    ['manifest', true],
    ['results', true],
    ['stdout', false],
    ['exit_code', false],
    ['report', true],
    ['list_output', false],
    ['baseline', false],
    ['pending_classifications', false],
    ['mode', false],
  ]);
  const mode = args.get('mode') ?? 'required';
  if (mode !== 'required' && mode !== 'pending') {
    process.stderr.write(
      `${program}: error: argument --mode: invalid choice: '${mode}' (choose from 'required', 'pending')\n`,
    );
    process.exit(2);
  }
  if (mode !== 'pending' && (!args.has('stdout') || !args.has('exit_code'))) {
    process.stderr.write(`${program}: error: --stdout and --exit-code are required in required mode\n`);
    process.exit(2);
  }
  try {
    const res =
      mode === 'pending'
        ? comparePending({
            manifest: args.get('manifest'),
            results: args.get('results'),
            report: args.get('report'),
            pendingClassifications: args.get('pending_classifications') ?? null,
          })
        : compareRequired({
            manifest: args.get('manifest'),
            results: args.get('results'),
            stdout: args.get('stdout'),
            exitCode: args.get('exit_code'),
            report: args.get('report'),
            listOutput: args.get('list_output') ?? null,
            baseline: args.get('baseline') ?? null,
            mode,
          });
    if (res.summary) process.stdout.write(`${res.summary}\n`);
    for (const line of res.errors) process.stderr.write(`error: ${line}\n`);
    process.exit(res.exitCode);
  } catch (err) {
    if (err instanceof Bad) {
      process.stderr.write(`error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
