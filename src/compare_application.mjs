#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Bad,
  CHECK_STATUSES,
  FAILING_STATUSES,
  addError,
  counter,
  counterAdd,
  counterGet,
  counterToObject,
  counterTotal,
  createErrors,
  dirExists,
  exact,
  executedScenarios,
  hasErrors,
  ids,
  isPlainObject,
  listDirs,
  multisetDiff,
  parseArgs,
  parseStrictInt,
  pyList,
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

const SCENARIO_CLASSES = ['applicable', 'mixed', 'fixture-declaration', 'absent-feature'];
const CHECK_CLASSES = [
  'applicable',
  'fixture-declaration',
  'absent-feature',
  'oracle-parity',
  'port-divergence',
];

function pyReprString(s) {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === quote) out += `\\${ch}`;
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out + quote;
}

function pyRepr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return pyReprString(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (isPlainObject(v)) {
    return `{${Object.entries(v)
      .map(([k, val]) => `${pyReprString(k)}: ${pyRepr(val)}`)
      .join(', ')}}`;
  }
  return String(v);
}

function pyStr(v) {
  return typeof v === 'string' ? v : pyRepr(v);
}

function pyKey(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return v;
  return pyStr(v);
}

function validateCheck(errs, label, check) {
  if (!isPlainObject(check)) {
    addError(errs, `${label}: entry must be an object`);
    return;
  }
  if (typeof check.class !== 'string' || !CHECK_CLASSES.includes(check.class)) {
    addError(errs, `${label}: invalid check class ${pyRepr(check.class ?? null)}`);
  }
  if (typeof check.expect !== 'string' || !CHECK_STATUSES.includes(check.expect)) {
    addError(errs, `${label}: invalid expectation ${pyRepr(check.expect ?? null)}`);
  }
  if (check.count !== undefined) {
    if (!Number.isInteger(check.count) || check.count < 1) {
      addError(errs, `${label}: count must be a positive integer`);
    }
  }
  if (check.class === 'applicable') {
    if (check.expect !== 'SUCCESS' && check.expect !== 'INFO') {
      addError(
        errs,
        `${label}: an applicable check cannot be expected to ${pyStr(check.expect ?? null)}`,
      );
    }
  } else if (typeof check.reason !== 'string') {
    addError(errs, `${label}: an excluded check needs a reason`);
  }
}

function validateScenarioExclusions(errs, label, entry, checks) {
  if (entry.class === 'applicable') {
    const excluded = Object.entries(checks)
      .filter(([, chk]) => isPlainObject(chk) && chk.class !== 'applicable')
      .map(([id]) => id)
      .sort();
    if (excluded.length > 0) {
      addError(errs, `${label}: applicable scenario contains excluded checks: ${pyList(excluded)}`);
    }
  } else if (entry.class === 'fixture-declaration' || entry.class === 'absent-feature') {
    const stray = Object.entries(checks)
      .filter(
        ([id, chk]) =>
          isPlainObject(chk) && chk.class === 'applicable' && id !== 'wire-schema-valid',
      )
      .map(([id]) => id)
      .sort();
    if (stray.length > 0) {
      addError(
        errs,
        `${label}: non-applicable scenario claims applicable checks: ${pyList(stray)}`,
      );
    }
  }
}

function validateGroup(errs, groupName, groupObj) {
  for (const [scenario, entry] of Object.entries(groupObj)) {
    const label = `${groupName}/${scenario}`;
    if (!isPlainObject(entry)) {
      addError(errs, `${label}: entry must be an object`);
      continue;
    }
    if (typeof entry.class !== 'string' || !SCENARIO_CLASSES.includes(entry.class)) {
      addError(errs, `${label}: invalid scenario class ${pyRepr(entry.class ?? null)}`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      addError(errs, `${label}: missing reason`);
    }
    if (!isPlainObject(entry.checks) || Object.keys(entry.checks).length === 0) {
      addError(errs, `${label}: missing checks map`);
    } else {
      for (const [checkId, chk] of Object.entries(entry.checks)) {
        validateCheck(errs, `${label}/${checkId}`, chk);
      }
      validateScenarioExclusions(errs, label, entry, entry.checks);
    }
  }
}

function loadClassification(filePath, errs) {
  let doc;
  try {
    doc = readJson(filePath, { dupPrefix: 'classification' });
  } catch (err) {
    if (err instanceof Bad) {
      addError(errs, `classification unavailable or malformed: ${err.message}`);
      return null;
    }
    throw err;
  }
  if (!isPlainObject(doc)) {
    addError(errs, 'classification must be an object');
    return null;
  }
  if (!isPlainObject(doc.runner) || typeof doc.runner.version !== 'string') {
    addError(errs, 'classification.runner.version is required');
  }
  for (const group of ['scenarios', 'unscored', 'classes']) {
    if (!isPlainObject(doc[group]) || Object.keys(doc[group]).length === 0) {
      addError(errs, `classification.${group} must be a non-empty object`);
    }
  }
  if (isPlainObject(doc.scenarios) && isPlainObject(doc.unscored)) {
    validateGroup(errs, 'scenarios', doc.scenarios);
    validateGroup(errs, 'unscored', doc.unscored);
    return doc;
  }
  return null;
}

function runSummary(checks) {
  if (checks.some((c) => FAILING_STATUSES.includes(c.status))) return 'fail';
  if (checks.some((c) => c.status === 'SUCCESS')) return 'pass';
  return 'inconclusive';
}

export function compareApplication(opts) {
  const {
    manifest,
    classification: classificationPath,
    results: resultsPath,
    stdout: stdoutPath,
    exitCode: exitCodePath,
    listOutput,
    report: reportPath,
  } = opts;

  const errs = createErrors();
  const classification = loadClassification(classificationPath, errs);
  let expected = [];
  try {
    expected = ids(manifest);
  } catch (err) {
    if (err instanceof Bad) {
      addError(errs, `manifest unavailable or malformed: ${err.message}`);
    } else {
      throw err;
    }
  }

  if (!classification) {
    const reportDoc = {
      mode: 'application',
      manifest,
      classification: classificationPath,
      errors: errs.lines,
      scenarios: {},
      run: {},
      gate: 'fail',
    };
    writeReport(reportPath, reportDoc);
    return { exitCode: 1, summary: null, errors: errs.lines, report: reportDoc };
  }

  const artifactRoot = path.dirname(resultsPath);
  let metadataOk = true;
  const runMeta = {};

  const metaFiles = [
    ['date_utc', 'run-date-utc.txt'],
    ['server_commit', 'server-commit.txt'],
    ['runner_version', 'runner-version.txt'],
    ['node_version', 'node-version.txt'],
    ['npm_version', 'npm-version.txt'],
    ['command', 'runner-command.txt'],
    ['server_identity', 'server-identity.txt'],
  ];

  for (const [key, filename] of metaFiles) {
    const res = readStripped(path.join(artifactRoot, filename));
    if (res.ok) {
      runMeta[key] = res.value;
    } else {
      addError(errs, `run metadata missing (${filename}): ${res.error}`);
      metadataOk = false;
    }
  }

  const wtRes = readFileSafe(path.join(artifactRoot, 'working-tree-status.txt'));
  if (wtRes.ok) {
    runMeta.working_tree_status_count = splitLines(wtRes.value).length;
  } else {
    addError(errs, `run metadata missing (working-tree-status.txt): ${wtRes.error}`);
    metadataOk = false;
  }

  const expectedVersion =
    isPlainObject(classification.runner) && typeof classification.runner.version === 'string'
      ? classification.runner.version
      : '';
  const observedVersion = typeof runMeta.runner_version === 'string' ? runMeta.runner_version : null;
  if (observedVersion !== expectedVersion) {
    addError(
      errs,
      `runner version changed: expected ${pyRepr(expectedVersion)}, observed ${pyRepr(observedVersion)}`,
    );
    metadataOk = false;
  }

  const scored = expected;
  let unscored = [];
  let runnerOk = metadataOk;

  const listRes = readFileSafe(listOutput);
  if (!listRes.ok) {
    addError(errs, `runner list parser error: ${listRes.error}`);
    runnerOk = false;
  } else {
    try {
      const before = errs.lines.length;
      exact('official scored list', runnerList(listRes.value), scored, errs);
      const parsed = runnerUnscored(listRes.value);
      unscored = parsed;
      const scoredSet = new Set(scored);
      if (new Set(parsed).size !== parsed.length || parsed.some((id) => scoredSet.has(id))) {
        addError(errs, 'official unscored list contains duplicates or scored IDs');
      }
      const classifiedUnscored = Object.keys(classification.unscored ?? {}).sort();
      exact('classified unscored list', [...parsed].sort(), classifiedUnscored, errs);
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

  const scenarioEntries = isPlainObject(classification.scenarios) ? classification.scenarios : {};
  const unscoredEntries = isPlainObject(classification.unscored) ? classification.unscored : {};

  exact(
    'classification scored scenarios',
    Object.keys(scenarioEntries).sort(),
    [...scored].sort(),
    errs,
  );

  const stdoutRes = readFileSafe(stdoutPath);
  if (!stdoutRes.ok) {
    addError(errs, `runner stdout missing: ${stdoutRes.error}`);
    runnerOk = false;
  } else {
    const before = errs.lines.length;
    exact('executed scenarios', executedScenarios(stdoutRes.value), [...scored, ...unscored], errs);
    if (!stdoutRes.value.includes('=== SUMMARY ===')) {
      addError(errs, 'runner summary missing');
    }
    if (errs.lines.length !== before) runnerOk = false;
  }

  let runnerExitCode = null;
  const exitRes = readStripped(exitCodePath);
  if (!exitRes.ok) {
    addError(errs, `runner exit code missing: ${exitRes.error}`);
    runnerOk = false;
  } else {
    const code = parseStrictInt(exitRes.value);
    if (code === null) {
      addError(
        errs,
        `runner exit code missing: invalid literal for int() with base 10: ${pyRepr(exitRes.value)}`,
      );
      runnerOk = false;
    } else {
      if (code !== 0 && code !== 1) {
        addError(errs, `runner crashed or timed out: exit ${code}`);
        runnerOk = false;
      }
      runnerExitCode = code;
    }
  }

  const allUniverse = [...scored, ...unscored];
  const allUniverseSet = new Set(allUniverse);
  const found = new Map();

  if (!dirExists(resultsPath)) {
    addError(errs, `runner result directory missing: ${resultsPath}`);
  } else {
    const dirsRes = listDirs(resultsPath);
    if (dirsRes.ok) {
      for (const name of dirsRes.value) {
        const scenario = scenarioOfResultDir(name);
        if (!scenario) {
          addError(errs, `unrecognized result directory: ${name}`);
        } else if (!allUniverseSet.has(scenario)) {
          addError(errs, `result directory for unknown scenario: ${name}`);
        } else {
          const full = path.join(resultsPath, name);
          const list = found.get(scenario) ?? [];
          list.push(full);
          found.set(scenario, list);
        }
      }
    }
    exact('result directories', [...found.keys()], allUniverse, errs);
    for (const scenario of [...found.keys()].sort()) {
      const paths = found.get(scenario);
      if (paths.length !== 1) {
        addError(errs, `duplicate result directory for ${scenario}: ${paths.length}`);
      }
    }
  }

  const observed = new Map();
  const raw = new Map();
  const outcomes = new Map();

  const classFor = (scenario) => {
    if (scenario in scenarioEntries) return scenarioEntries[scenario]?.class ?? null;
    if (scenario in unscoredEntries) return unscoredEntries[scenario]?.class ?? null;
    return null;
  };

  for (const scenario of allUniverse) {
    const entry = { class: classFor(scenario) };
    outcomes.set(scenario, entry);
    const paths = found.get(scenario) ?? [];
    if (paths.length !== 1) {
      addError(errs, `missing or duplicate result directory: ${scenario}`);
      entry.result = 'inconclusive';
      raw.set(scenario, 'inconclusive');
    } else {
      const checksPath = path.join(paths[0], 'checks.json');
      try {
        const parsedChecks = readChecks(checksPath);
        const summary = runSummary(parsedChecks.checks);
        observed.set(scenario, parsedChecks.checks);
        raw.set(scenario, summary);
        entry.checks_path = relativePath(artifactRoot, checksPath);
        const statusMap = {};
        for (const c of parsedChecks.checks) {
          statusMap[c.id] = c.status;
        }
        entry.checks = statusMap;
        entry.check_counts = counterToObject(counter(parsedChecks.checks.map((c) => c.status)));
        if (parsedChecks.failed.length > 0) {
          entry.failed_check_ids = parsedChecks.failed;
        }
      } catch (err) {
        if (err instanceof Bad) {
          addError(errs, `checks unavailable or malformed: ${scenario}: ${err.message}`);
          entry.result = 'inconclusive';
          raw.set(scenario, 'inconclusive');
        } else {
          throw err;
        }
      }
    }
  }

  const checkClassesCounter = counter([]);
  const checkStatusesCounter = counter([]);
  const applicableCounter = counter([]);
  const excludedButRunnerPasses = [];

  for (const [groupName, entries] of [
    ['scenarios', scenarioEntries],
    ['unscored', unscoredEntries],
  ]) {
    for (const [scenario, classified] of Object.entries(entries)) {
      const checks = observed.get(scenario);
      if (!checks) continue;
      const expectedChecks = isPlainObject(classified?.checks) ? classified.checks : {};
      const expectedIds = [];
      for (const [checkId, spec] of Object.entries(expectedChecks)) {
        const cnt = Number.isInteger(spec?.count) ? Math.max(spec.count, 0) : 1;
        for (let i = 0; i < cnt; i += 1) expectedIds.push(checkId);
      }
      multisetDiff(
        `${groupName}/${scenario} check IDs`,
        checks.map((c) => c.id).sort(),
        expectedIds.sort(),
        errs,
      );

      const applicableFailed = [];
      for (const [checkId, spec] of Object.entries(expectedChecks)) {
        const occurrences = checks.filter((c) => c.id === checkId);
        const klass = spec?.class ?? null;
        for (const chk of occurrences) {
          counterAdd(checkClassesCounter, pyKey(klass), 1);
          counterAdd(checkStatusesCounter, chk.status, 1);
          if (pyKey(klass) === 'applicable') {
            counterAdd(applicableCounter, chk.status, 1);
            if (FAILING_STATUSES.includes(chk.status)) {
              applicableFailed.push(checkId);
            }
          }
          const expectedStatus = spec?.expect ?? null;
          if (expectedStatus !== chk.status) {
            addError(
              errs,
              `${groupName}/${scenario}/${checkId}: expected ${pyStr(expectedStatus)}, observed ${chk.status}`,
            );
          }
        }
      }

      if (applicableFailed.length > 0) {
        addError(
          errs,
          `${groupName}/${scenario}: applicable checks failed: ${pyList(applicableFailed)}`,
        );
      }
      if (classified?.class === 'applicable' && applicableFailed.length > 0) {
        addError(errs, `${groupName}/${scenario}: an applicable scenario must pass every check`);
      }

      const entry = outcomes.get(scenario);
      if (entry) {
        const summary = raw.get(scenario) ?? 'inconclusive';
        entry.raw = summary;
        const excluded =
          classified?.class === 'fixture-declaration' || classified?.class === 'absent-feature';
        entry.result = excluded ? 'excluded' : applicableFailed.length > 0 ? 'fail' : 'pass';
        if (entry.result === 'excluded' && summary === 'pass') {
          excludedButRunnerPasses.push(scenario);
        }
      }
    }
  }

  if (!runnerOk) {
    for (const entry of outcomes.values()) {
      entry.result = 'inconclusive';
    }
  }

  const scenariosByClass = counter([...outcomes.values()].map((e) => pyKey(e.class)));
  const counted = (universe) => {
    const c = counter(universe.map((s) => raw.get(s) ?? 'inconclusive'));
    return {
      pass: counterGet(c, 'pass'),
      fail: counterGet(c, 'fail'),
      inconclusive: counterGet(c, 'inconclusive'),
    };
  };

  const gate = hasErrors(errs) ? 'fail' : 'pass';
  const scenariosObj = {};
  for (const [scenario, entry] of outcomes.entries()) {
    scenariosObj[scenario] = entry;
  }

  const reportDoc = {
    mode: 'application',
    manifest,
    classification: classificationPath,
    errors: errs.lines,
    scenarios: scenariosObj,
    run: runMeta,
    ...(runnerExitCode !== null ? { runner_exit_code: runnerExitCode } : {}),
    tallies: {
      scenarios_by_class: counterToObject(scenariosByClass),
      checks_by_class: counterToObject(checkClassesCounter),
      check_statuses: counterToObject(checkStatusesCounter),
      applicable_checks: counterToObject(applicableCounter),
      scored_scenarios: counted(scored),
      unscored_scenarios: counted(unscored),
      scored_total: scored.length,
      unscored_total: unscored.length,
      excluded_scenarios_that_the_runner_passes: [...excludedButRunnerPasses].sort(),
    },
    applicable_check_total: counterTotal(applicableCounter),
    gate,
  };

  writeReport(reportPath, reportDoc);
  const passedApplicable =
    counterGet(applicableCounter, 'SUCCESS') + counterGet(applicableCounter, 'INFO');
  const summary = `application: ${counterTotal(applicableCounter)} applicable checks (${passedApplicable} passed), ${counterTotal(checkClassesCounter)} checks classified; gate=${gate}; report=${reportPath}`;

  return {
    exitCode: hasErrors(errs) ? 1 : 0,
    summary,
    errors: errs.lines,
    report: reportDoc,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs('compare_application', [
    ['manifest', true],
    ['classification', true],
    ['results', true],
    ['stdout', true],
    ['exit_code', true],
    ['list_output', true],
    ['report', true],
  ]);
  const res = compareApplication({
    manifest: args.get('manifest'),
    classification: args.get('classification'),
    results: args.get('results'),
    stdout: args.get('stdout'),
    exitCode: args.get('exit_code'),
    listOutput: args.get('list_output'),
    report: args.get('report'),
  });
  if (res.summary) process.stdout.write(`${res.summary}\n`);
  for (const line of res.errors) process.stderr.write(`error: ${line}\n`);
  process.exit(res.exitCode);
}
