#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainObject, parseArgs, readJson } from './compare_common.mjs';

export function checkReadinessFile(responsePath) {
  let doc;
  try {
    doc = readJson(responsePath);
  } catch {
    return false;
  }
  if (!isPlainObject(doc)) return false;
  return (
    doc.jsonrpc === '2.0' &&
    doc.id === 'readiness' &&
    isPlainObject(doc.result)
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs('readiness_check', [['response', true]]);
  if (!checkReadinessFile(args.get('response'))) {
    process.exit(1);
  }
}
