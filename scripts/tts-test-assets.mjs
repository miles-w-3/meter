import { mkdirSync, writeFileSync, openSync, ftruncateSync, closeSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { speechAssets, speechModelDirectory } from '../server/tts-install.ts';

// Sparse files are protocol fixtures only, not valid Phonon models.
export function setupSpeechAssets(root, real) {
  const dir = join(root, speechModelDirectory);
  mkdirSync(dir);
  for (const asset of speechAssets) {
    if (real) copyFileSync(join(real, asset.name), join(dir, asset.name));
    else { const fd = openSync(join(dir, asset.name), 'w'); ftruncateSync(fd, asset.size); closeSync(fd); }
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(speechAssets.map(({name, sha256, size}) => ({name, sha256, size}))));
}
