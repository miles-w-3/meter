import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";

// One safe path component; preserve Unicode letters and digits but never dots,
// separators, controls or shell punctuation. Bound UTF-8 length for filesystems.
export function conduitDirectoryName(name: string) {
  const slug = name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  let result = "";
  for (const char of slug) {
    if (Buffer.byteLength(result + char) > 100) break;
    result += char;
  }
  return result.replace(/-+$/, "") || "conduit";
}

// mkdir without recursive is the reservation: never open, empty, or reuse an
// existing path, even when it is a file or symlink. Also skip paths still
// registered in the DB if their directories were deleted outside Meter.
export async function allocateConduitDirectory(data: string, name: string, registered: (canonical: string) => boolean) {
  const parent = join(data, "conduits");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Conduit directory root must be a directory, not a symlink");
  const stem = conduitDirectoryName(name);
  for (let n = 1; n <= 100000; n++) {
    const path = join(parent, n === 1 ? stem : `${stem}-${n}`);
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      const canonical = await realpath(path);
      if (!registered(canonical)) return canonical;
    } catch (error) {
      await rmdir(path).catch(() => {});
      throw error;
    }
    await rmdir(path);
  }
  throw new Error("Unable to allocate a Conduit directory");
}
