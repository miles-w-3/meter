import {inspectImage} from '../contracts/images.ts';
import type {ImageAttachment} from '../contracts/schemas.ts';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, open, readdir, readFile, rename, rm} from 'node:fs/promises';
import {join} from 'node:path';

export const MAX_MEDIA_BYTES = 2_000_000;

export type InboundMedia = {kind: 'photo' | 'document'; fileId: string; caption: string};

/** Validate Telegram metadata without retaining attacker-supplied filenames or paths. */
export function parseInboundMedia(message: {photo?: unknown; document?: unknown; voice?: unknown; caption?: unknown}): InboundMedia | undefined {
  if (message.voice !== undefined || (message.photo !== undefined) === (message.document !== undefined)) return undefined;
  const caption = message.caption === undefined ? '' : message.caption;
  if (typeof caption !== 'string' || caption.length > 1024 || !caption.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(caption)) return undefined;
  const validFile = (entry: unknown): entry is {file_id: string; file_size: number} => {
    if (!entry || typeof entry !== 'object') return false;
    const file = entry as {file_id?: unknown; file_size?: unknown};
    return typeof file.file_id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(file.file_id) &&
      typeof file.file_size === 'number' && Number.isSafeInteger(file.file_size) && file.file_size > 0 && file.file_size <= MAX_MEDIA_BYTES;
  };
  if (message.photo !== undefined) {
    if (!Array.isArray(message.photo) || !message.photo.length || message.photo.length > 16) return undefined;
    const candidates = message.photo.filter(validFile);
    if (!candidates.length) return undefined;
    const best = candidates.reduce((a, b) => b.file_size > a.file_size ? b : a);
    return {kind: 'photo', fileId: best.file_id, caption};
  }
  if (!validFile(message.document)) return undefined;
  const doc = message.document as {file_id: string; mime_type?: unknown};
  // No voice/audio documents. Never trust or use the original filename.
  if (typeof doc.mime_type !== 'string' || !['application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'image/png', 'image/jpeg'].includes(doc.mime_type.toLowerCase())) return undefined;
  return {kind: 'document', fileId: doc.file_id, caption};
}

function checkInput(data: Uint8Array): void {
  if (!(data instanceof Uint8Array) || data.byteLength === 0 || data.byteLength > MAX_MEDIA_BYTES) throw new Error('Invalid media size');
}

/** Check bounded headers, without decoding or changing original bytes. */
export function prepareInboundImage(data: Uint8Array): ImageAttachment {
  checkInput(data);
  const bytes = Buffer.from(data);
  const image = inspectImage(bytes);
  if (!image) throw new Error('Invalid image');
  return {data: bytes.toString('base64'), mimeType: image.mimeType};
}

// The random token is generated and journaled by the relay, never Telegram.
// A fixed POSIX root makes the submitted path stable across process restarts.
function durableDirectory(token:string):string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token)) throw new Error('Invalid staging token');
  return join(process.env.METER_HOME || '/tmp',`conduit-inbound-${token}`);
}
export async function stageDurableInboundDocument(token:string,data:Uint8Array):Promise<string> {
  checkInput(data);
  const bytes=Buffer.from(data), dir=durableDirectory(token), path=join(dir,'document');
  try { await mkdir(dir,{mode:0o700}); } catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
  const info=await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid!==process.getuid?.() || (info.mode & 0o077)!==0) throw new Error('Unsafe document stage');
  try {
    const fileInfo=await lstat(path);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.uid!==process.getuid?.() || (fileInfo.mode & 0o077)!==0 || fileInfo.size!==bytes.length || !(await readFile(path)).equals(bytes)) throw new Error('Document stage mismatch');
    return path;
  } catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
  // Singleton relay ownership permits removal of interrupted private temp writes.
  for (const name of await readdir(dir)) if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name)) await rm(join(dir,name),{force:true});
  const temp=join(dir,randomUUID());
  const file=await open(temp,'wx',0o600);
  try { await file.writeFile(bytes); await file.sync(); } catch (error) { await file.close(); await rm(temp,{force:true}); throw error; }
  await file.close();
  try { await rename(temp,path); } catch (error) { await rm(temp,{force:true}); throw error; }
  return path;
}
export async function cleanupDurableInboundDocument(token:string):Promise<void> {
  await rm(durableDirectory(token),{recursive:true,force:true});
}
