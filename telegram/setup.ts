import { TelegramState } from './state.ts';
import type { TelegramTransport } from './relay.ts';

// Local interactive setup never pairs the first Telegram sender. The owner ID
// is explicitly supplied on the host; private bot-chat IDs equal user IDs.
export async function setupOwner(state: TelegramState, telegram: Pick<TelegramTransport,'getMe'>, ask: (prompt:string)=>Promise<string>, say: (message:string)=>void) {
  const me=await telegram.getMe();
  if (!Number.isSafeInteger(me.id) || me.id<=0 || !me.username || !/^[A-Za-z0-9_]{5,32}$/.test(me.username)) throw new Error('Bot identity or username unavailable');
  if (me.has_topics_enabled!==true) throw new Error('Enable private bot topics before setup');
  const bot=String(me.id);
  say(`Bot @${me.username} (${bot}). No Conduits are connected automatically.`);
  say('Anyone controlling the owner Telegram account can use the normal capabilities and approvals of connected Conduits, including coding, shell, file edits and delegation.');
  const owner=(await ask('Numeric Telegram owner user ID: ')).trim();
  if (!/^[1-9][0-9]*$/.test(owner) || !Number.isSafeInteger(Number(owner))) throw new Error('Invalid owner user ID');
  const confirm=(await ask('Type YES to authorize this owner and private chat: ')).trim();
  if (confirm!=='YES') throw new Error('Setup not confirmed');
  state.configureOwner(bot,owner,owner);
  state.setBotUsername(bot,me.username);
  say('Owner configured. Start the private bot chat and use /connect to choose Conduits.');
  return {bot,owner};
}
