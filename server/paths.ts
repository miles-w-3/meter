import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Shared host paths; preserve the daemon's existing defaults and overrides.
export function meterHome(env: NodeJS.ProcessEnv=process.env, platform: NodeJS.Platform=process.platform, home=homedir()) {
  const config=platform==='darwin' ? join(home,'Library','Application Support') : env.XDG_CONFIG_HOME || join(home,'.config');
  return resolve(env.METER_HOME || join(config,'meter'));
}
export function relayPaths(env: NodeJS.ProcessEnv=process.env, platform: NodeJS.Platform=process.platform, home=homedir()) {
  const meter=meterHome(env,platform,home);
  const relay=env.METER_TELEGRAM_HOME || join(meter,'telegram');
  return { meter, relay, socket:env.METER_SOCKET || join(meter,'workspace.sock'), token:env.METER_TELEGRAM_TOKEN_FILE || join(relay,'bot-token') };
}
