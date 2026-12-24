import { readFileSync, statSync } from 'node:fs';
import { replay } from './replay.js';
import { MAX_BYTES } from './tape.js';

try {
  const path = process.argv[2];
  if (!path) throw Error('node lab/replay-cli.mjs recording.json [--check]');
  if (statSync(path).size>MAX_BYTES) throw Error('File exceeds 64 MiB');
  const result=replay(JSON.parse(readFileSync(path,'utf8')));
  console.log(JSON.stringify(result,null,2));
  if (result.mismatches && process.argv.includes('--check')) process.exitCode=1;
} catch (e) {
  console.error(e.message);
  process.exitCode=2;
}
