import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dictationWorkerDirectory } from '../server/dictation.ts';
const root = mkdtempSync(join(tmpdir(), 'meter-dictation-discovery-'));
const data = join(root, 'data'), bundle = join(root, 'bundle');
mkdirSync(data); mkdirSync(bundle);
function executable(dir, name) { const path = join(dir, name); writeFileSync(path, 'fixture'); chmodSync(path, 0o755); }
try {
  executable(data, 'meter-speech');
  executable(bundle, 'meter-speech');
  assert.equal(dictationWorkerDirectory(undefined, data, bundle, false), bundle);
  assert.equal(dictationWorkerDirectory('/explicit', data, bundle, false), '/explicit');
  assert.equal(dictationWorkerDirectory(undefined, data, bundle, true), bundle);
  executable(data, 'meter-dictation');
  assert.equal(dictationWorkerDirectory(undefined, data, bundle, true), data);
  executable(bundle, 'meter-dictation');
  assert.equal(dictationWorkerDirectory(undefined, data, bundle, true), bundle);
  rmSync(join(data, 'meter-speech')); rmSync(join(bundle, 'meter-speech'));
  executable(data, 'meter-dictation-nano');
  assert.equal(dictationWorkerDirectory(undefined, data, bundle, false), data);
  console.log('Dictation worker discovery: overrides, engines, bundled priority and legacy fallback passed');
} finally { rmSync(root, {recursive: true, force: true}); }
