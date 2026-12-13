import { withSpeechDaemon } from './tts-test-daemon.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

await withSpeechDaemon(async (data, real) => {
  const go = spawn(process.env.GO_EXE || 'go', ['test', '-count=1', '-run', '^TestSpeechGoClientDaemonE2E$', '-v', './internal/client'], {
    cwd: 'go', env: { ...process.env, METER_TTS_E2E_HOME: data }, stdio: 'inherit',
  });
  const [code] = await once(go, 'exit');
  if (code !== 0) throw new Error(`Go client end-to-end test failed (${code})`);
  console.log(`${real ? 'Real Phonon TTS' : 'Fixture worker'} Go client/daemon test passed`);
});
