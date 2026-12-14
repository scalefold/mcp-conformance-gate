#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Bad,
  addError,
  createErrors,
  exact,
  hasErrors,
  ids,
  parseArgs,
  readFileSafe,
  runnerList,
} from './compare_common.mjs';

export function checkManifest(manifestPath, listOutputPath) {
  const errs = createErrors();
  try {
    const expected = ids(manifestPath);
    const listRes = readFileSafe(listOutputPath);
    const actual = listRes.ok
      ? runnerList(listRes.value)
      : (addError(errs, `runner list output unavailable: ${listRes.error}`), []);
    exact('official runner manifest', actual, expected, errs);
  } catch (err) {
    if (err instanceof Bad) {
      addError(errs, err.message);
    } else {
      throw err;
    }
  }
  return errs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs('manifest_check', [
    ['manifest', true],
    ['list_output', true],
  ]);
  const errs = checkManifest(args.get('manifest'), args.get('list_output'));
  if (hasErrors(errs)) {
    process.stderr.write(`${errs.lines.join('\n')}\n`);
    process.exit(1);
  }
}
