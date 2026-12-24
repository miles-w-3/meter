import type { Models } from '@earendil-works/pi-ai';

const endpoint = 'https://chatgpt.com/backend-api/wham/usage';
const deadlineMs = 10_000;
const maxBytes = 64 * 1024;

function accountFromToken(token: string): string | undefined {
  const part = token.split('.')[1];
  if (!part || part.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(part)) return;
  try {
    const payload: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    const auth = record(record(payload)?.['https://api.openai.com/auth']);
    return typeof auth?.chatgpt_account_id === 'string' ? auth.chatgpt_account_id : undefined;
  } catch { return; }
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function duration(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 24) return `${hours}h${rest ? ` ${rest}m` : ''}`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ''}${rest ? ` ${rest}m` : ''}`;
}
function windowLine(name: string, raw: unknown): string {
  const window = record(raw);
  if (!window) return `${name}: unavailable`;
  const seconds = finite(window.limit_window_seconds);
  const label = seconds !== undefined && seconds > 0 && seconds <= 366 * 86400 ? duration(seconds) : name;
  const used = finite(window.used_percent);
  const remaining = used !== undefined && used >= 0 && used <= 100 ? `${Number((100-used).toFixed(1))}% remaining` : 'remaining unavailable';
  const at = finite(window.reset_at);
  const after = finite(window.reset_after_seconds);
  let reset = '';
  if (at !== undefined && at >= 0 && at <= 253402300799) reset = `; resets ${new Date(at * 1000).toISOString().replace('.000Z', ' UTC')}`;
  else if (after !== undefined && after >= 0 && after <= 366 * 86400) reset = `; resets in ${duration(after)}`;
  return `${label}: ${remaining}${reset}`;
}

async function readBounded(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('missing body');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new Error('response too large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
  } finally { await reader.cancel().catch(() => {}); }
}

/** On-demand provider-reported usage. Auth and errors never leave this function. */
export async function fetchCodexUsage(models: Models): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  // Also bound callers if an injected auth provider ignores cancellation.
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('timeout')), {once:true}));
  try {
    const resolved = await Promise.race([models.getAuth('openai-codex', {signal:controller.signal}), aborted]);
    const token = resolved?.auth.apiKey;
    const headers = resolved?.auth.headers;
    const accountHeader = headers && Object.entries(headers).find(([key]) => key.toLowerCase() === 'chatgpt-account-id')?.[1];
    const account = accountHeader ?? (typeof token === 'string' ? accountFromToken(token) : undefined);
    if (typeof token !== 'string' || !token || typeof account !== 'string' || !account || /[\r\n]/.test(token + account))
      return 'Codex usage unavailable: Codex account authentication is not configured.';
    const response = await Promise.race([fetch(endpoint, {headers:{Authorization:`Bearer ${token}`,'ChatGPT-Account-ID':account,'OpenAI-Beta':'codex-1',originator:'Codex Desktop'},redirect:'error',signal:controller.signal}), aborted]);
    if (!response.ok) {
      if (response.body) await Promise.race([response.body.cancel().catch(() => {}), aborted]);
      return response.status === 401 || response.status === 403 ? 'Codex usage unavailable: authentication was rejected.' : 'Codex usage unavailable: provider request failed.';
    }
    const payload = record(await Promise.race([readBounded(response), aborted]));
    const rate = record(payload?.rate_limit);
    if (!rate) return 'Codex usage unavailable: provider response has no usage windows.';
    return ['Codex usage (provider reported)',windowLine('Primary',rate.primary_window),windowLine('Secondary',rate.secondary_window)].join('\n');
  } catch { return 'Codex usage unavailable: request or authentication failed.'; }
  finally { clearTimeout(timer); controller.abort(); }
}
