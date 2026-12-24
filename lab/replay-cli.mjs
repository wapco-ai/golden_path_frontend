import { readFileSync, statSync } from 'node:fs';
import { replay } from './replay.js';
import { comparePdr } from './pdrReplay.js';
import { MAX_BYTES } from './tape.js';

function readJson(path) {
  if (statSync(path).size > MAX_BYTES) throw Error('File exceeds 64 MiB');
  return JSON.parse(readFileSync(path,'utf8'));
}

try {
  const [path, flag, modelPath] = process.argv.slice(2);
  if (!path || ![undefined,'--check','--pdr'].includes(flag) || (modelPath && flag !== '--pdr')) {
    throw Error('node lab/replay-cli.mjs recording.json [--check | --pdr [model.json]]');
  }
  const tape = readJson(path);
  const result = flag === '--pdr' ? comparePdr(tape, modelPath ? readJson(modelPath) : {}) : replay(tape);
  console.log(JSON.stringify(result,null,2));
  if (result.mismatches && flag === '--check') process.exitCode = 1;
} catch (e) {
  console.error(e.message);
  process.exitCode = 2;
}
