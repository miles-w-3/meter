import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Snapshot user instructions at conversation creation; a missing file is optional. */
export async function userAgentInstructions(enabled: boolean, home = homedir()): Promise<string | undefined> {
  if (!enabled) return undefined;
  const path = join(home, "AGENTS.md");
  try {
    const content = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
    return content ? `User instructions from ${path}:\n\n${content}` : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
