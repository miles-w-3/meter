import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Workspaces, ProjectNameConflict } from "./workspaces.ts";
import { allocateConduitDirectory, conduitDirectoryName } from "./conduit-directory.ts";

test("project names are globally unique without breaking existing directories or legacy duplicates", () => {
  const w = new Workspaces(":memory:");
  try {
    const a = w.register("/a", "  Alpha  ")!;
    const b = w.register("/b", "Beta")!;
    assert.equal(a.name, "Alpha");
    assert.throws(() => w.register("/c", " aLPHa "), ProjectNameConflict);
    // Idempotent directory registration does not rename or check another name.
    assert.equal(w.register("/a", "Beta"), undefined);
    assert.equal(w.projectAtCwd("/a")!.name, "Alpha");
    assert.throws(() => w.renameProject(String(b.id), " ALPHA "), ProjectNameConflict);
    assert.equal(w.renameProject("missing", "Alpha"), undefined);
    assert.equal(w.renameProject(String(a.id), " aLPHa ")!.name, "aLPHa");
    w.db.prepare("INSERT INTO projects VALUES (?, ?, ?)").run("legacy", "/legacy", " ALPHA ");
    assert.equal(w.renameProject("legacy", "alpha")!.name, "alpha");
    assert.throws(() => w.register("/d", "Alpha"), ProjectNameConflict);
    assert.throws(() => w.renameProject(String(b.id), "alpha"), ProjectNameConflict);
    assert.equal(w.renameProject("legacy", "Gamma")!.name, "Gamma");
    assert.throws(() => w.register("/d", "gamma"), ProjectNameConflict);
    assert.equal(w.register("/e", "École")!.name, "École");
    assert.throws(() => w.register("/f", "éCOLE"), ProjectNameConflict);
  } finally { w.db.close(); }
});

test("conduit directory allocation is readable, isolated, collision safe and race safe", async () => {
  const home = await mkdtemp(join(tmpdir(), "meter-conduit-dir-"));
  try {
    const parent = join(home, "conduits");
    await mkdir(parent);
    await mkdir(join(parent, "my-project"));
    await writeFile(join(parent, "my-project", "keep"), "untouched");
    await writeFile(join(parent, "my-project-2"), "file");
    const registered = new Set([join(await realpath(parent), "my-project-3")]);
    const path = await allocateConduitDirectory(home, "  My / Project  ", p => registered.has(p));
    assert.equal(path, join(await realpath(parent), "my-project-4"));
    assert.equal(await readFile(join(parent, "my-project", "keep"), "utf8"), "untouched");
    assert.equal(await readFile(join(parent, "my-project-2"), "utf8"), "file");
    const [one, two] = await Promise.all([allocateConduitDirectory(home, "Same", () => false), allocateConduitDirectory(home, "Same", () => false)]);
    assert.notEqual(one, two);
    assert.equal(dirname(one), await realpath(parent));
    assert.equal(conduitDirectoryName("../../foo\\bar"), "foo-bar");
    assert.equal(conduitDirectoryName("..."), "conduit");
    assert.ok(Buffer.byteLength(conduitDirectoryName("界".repeat(100))) <= 100);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("conduit directory parent refuses symlinks", async () => {
  const home = await mkdtemp(join(tmpdir(), "meter-conduit-symlink-"));
  try {
    await mkdir(join(home, "elsewhere"));
    await symlink(join(home, "elsewhere"), join(home, "conduits"));
    await assert.rejects(allocateConduitDirectory(home, "safe", () => false), /not a symlink/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
