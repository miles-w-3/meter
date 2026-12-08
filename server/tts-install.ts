import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync, readlinkSync, lstatSync, constants, accessSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

type Asset = { name: string; url: string; sha256: string; maxBytes: number; size?: number };
export const speechModelDirectory = "phonon-31m-en-q8-v1";
const modelBase = "https://huggingface.co/gradium/phonon-31m-en/resolve/8f7a37c94a4c58b04c8287300c53f11d2e208eae";
export const speechAssets: readonly Asset[] = [
  { name: "model.q8.gguf", url: `${modelBase}/model.q8.gguf`, sha256: "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae", size: 64512352, maxBytes: 64512352 },
  { name: "config.json", url: `${modelBase}/config.json`, sha256: "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85", size: 4634, maxBytes: 4634 },
  { name: "tokenizer.json", url: `${modelBase}/tokenizer.json`, sha256: "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936", size: 277967, maxBytes: 277967 },
  { name: "zoey.safetensors", url: "https://huggingface.co/gradium/phonon-voices/resolve/da6c9ec0d47be8df5c87c730a3aa97187f3229c3/voices/NbpkqMVS3CJeq2j8.safetensors", sha256: "97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23", size: 256136, maxBytes: 256136 },
];
const manifest = (assets: readonly Asset[]) => JSON.stringify(assets.map(({name, sha256, size}) => ({name, sha256, size})));

/** Only a complete installation with its matching manifest is discoverable. */
export function speechModelReady(dir: string, assets: readonly Asset[] = speechAssets): boolean {
  try {
    const rootStat = lstatSync(dir);
    if (rootStat.isSymbolicLink()) {
      const link = readlinkSync(dir);
      if (!/^\.speech-install-[0-9a-f-]{36}$/.test(link) || !lstatSync(join(dirname(dir), link)).isDirectory()) return false;
    } else if (!rootStat.isDirectory()) return false;
    const manifestPath = join(dir, "manifest.json");
    const manifestStat = lstatSync(manifestPath);
    if (!manifestStat.isFile() || manifestStat.size > 16_384 || readFileSync(manifestPath, "utf8") !== manifest(assets)) return false;
    return assets.every(asset => {
      const path = join(dir, asset.name);
      const stat = lstatSync(path);
      if (!stat.isFile() || (asset.size !== undefined && stat.size !== asset.size)) return false;
      accessSync(path, constants.R_OK);
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = fstatSync(fd);
        if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) return false;
        const hash = createHash("sha256");
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          const n = readSync(fd, buffer, 0, buffer.length, null);
          if (!n) break;
          hash.update(buffer.subarray(0, n));
        }
        const after = fstatSync(fd);
        return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && hash.digest("hex") === asset.sha256;
      } finally { closeSync(fd); }
    });
  } catch { return false; }
}

/** Verify all files in a private sibling staging directory before publishing. */
export async function installSpeech(data: string, signal: AbortSignal, assets: readonly Asset[] = speechAssets, request: typeof fetch = fetch) {
  const target = join(data, speechModelDirectory);
  if (speechModelReady(target, assets)) return;
  try { lstatSync(target); throw new Error("Speech model directory already exists but is incomplete; move it aside before retrying"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const id = randomUUID();
  const stage = join(data, ".speech-stage-" + id);
  const publishedName = ".speech-install-" + id;
  const published = join(data, publishedName);
  let linked = false;
  await mkdir(stage, { mode: 0o700 });
  try {
    for (const asset of assets) {
      if (!/^[a-z0-9._-]+$/.test(asset.name) || asset.name === "." || asset.name === ".." || asset.name === "manifest.json") throw new Error("Invalid speech asset name");
      let url = new URL(asset.url);
      let response: Response | undefined;
      for (let redirects = 0; redirects <= 8; redirects++) {
        if (url.protocol !== "https:") throw new Error("Invalid speech download redirect");
        response = await request(url, { signal, redirect: "manual" });
        if (response.status < 300 || response.status >= 400) break;
        const next = response.headers.get("location");
        if (!next || redirects === 8) throw new Error("Invalid speech download redirect");
        url = new URL(next, url);
      }
      if (!response?.ok || !response.body) throw new Error(`Speech download failed (HTTP ${response?.status ?? "unknown"})`);
      const hash = createHash("sha256");
      let count = 0;
      const verify = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        count += chunk.length;
        if (count > asset.maxBytes) return callback(new Error("Speech asset exceeds size limit"));
        hash.update(chunk); callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), verify, createWriteStream(join(stage, asset.name), { flags: "wx", mode: 0o600 }), { signal });
      if ((asset.size !== undefined && count !== asset.size) || hash.digest("hex") !== asset.sha256) throw new Error("Speech asset did not match its expected SHA-256 or size");
    }
    await writeFile(join(stage, "manifest.json"), manifest(assets), { mode: 0o600, flag: "wx", signal });
    signal.throwIfAborted();
    // A relative, exclusively created pointer publishes the complete directory
    // atomically without ever replacing an existing path (including symlinks).
    await rename(stage, published);
    signal.throwIfAborted();
    try { await symlink(publishedName, target, "dir"); linked = true; }
    catch (error) { if (!speechModelReady(target, assets)) throw error; }
  } finally {
    await rm(stage, { recursive: true, force: true });
    if (!linked) await rm(published, { recursive: true, force: true });
  }
}
