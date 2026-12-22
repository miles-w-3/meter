/** Bounded header inspection only: not a decoder, validator of all image data, or malware scanner. */
import type { ImageAttachment } from "./schemas.ts";
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export function inspectImage(input: Uint8Array): {mimeType: ImageAttachment['mimeType']; width: number; height: number} | undefined {
  if (!(input instanceof Uint8Array) || !input.length || input.length > MAX_IMAGE_BYTES) return;
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let mimeType: ImageAttachment['mimeType'], width = 0, height = 0;
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') return;
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20); mimeType = 'image/png';
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // Walk length-delimited marker segments, never entropy-decode the scan.
    // Require a real frame header and an end-of-image marker at the end.
    if (bytes[bytes.length-2] !== 0xff || bytes[bytes.length-1] !== 0xd9) return;
    let pos = 2; let found = false, scan = false;
    while (pos < bytes.length - 2) {
      if (bytes[pos++] !== 0xff) return;
      while (pos < bytes.length && bytes[pos] === 0xff) pos++;
      if (pos >= bytes.length) return;
      const marker = bytes[pos++];
      if (marker === 0xda) {
        if (pos + 2 > bytes.length - 2) return;
        const length = bytes.readUInt16BE(pos);
        if (length < 6 || pos + length > bytes.length - 2) return;
        scan = true; break;
      }
      if (marker === 0xd9) break;
      if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return;
      if (pos + 2 > bytes.length) return;
      const length = bytes.readUInt16BE(pos);
      if (length < 2 || pos + length > bytes.length - 2) return;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        if (found || length < 8) return;
        height = bytes.readUInt16BE(pos+3); width = bytes.readUInt16BE(pos+5); found = true;
      }
      pos += length;
    }
    if (!found || !scan) return;
    mimeType = 'image/jpeg';
  } else return;
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) return;
  return {mimeType, width, height};
}
