import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

// A disposable fixture daemon and home, never the user's running daemon.
const home = await mkdtemp(join(tmpdir(), "meter-project-api-"));
const child = spawn(process.execPath, ["server/main.ts"], { env: { ...process.env, METER_HOME: home, PI_PROVIDER: "fixture", PI_TRANSPORT: "tcp" }, stdio: "ignore" });
try {
  let endpoint;
  for (let i = 0; i < 200; i++) {
    endpoint = JSON.parse(await readFile(join(home, "endpoint.json"), "utf8").catch(() => "null"));
    if (endpoint) break;
    if (child.exitCode !== null) throw new Error("fixture daemon exited");
    await sleep(50);
  }
  assert.ok(endpoint, "fixture daemon started");
  async function request(path, method, body) {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method, headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const cwd = join(home, "regular");
  await mkdir(cwd);
  const regular = await request("/v1/projects", "POST", { cwd, name: "Regular" });
  assert.equal(regular.status, 201);
  const duplicateCwd = await request("/v1/projects", "POST", { cwd, name: "ignored" });
  assert.equal(duplicateCwd.status, 409);
  assert.equal(duplicateCwd.body.code, "project_exists");
  const conflict = await request("/v1/conduits", "POST", { name: " REGULAR " });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "project_name_exists");
  assert.match(conflict.body.message, /different name/i);
  await mkdir(join(home, "conduits", "build-team"), { recursive: true });
  await writeFile(join(home, "conduits", "build-team", "keep"), "safe");
  const conduit = await request("/v1/conduits", "POST", { name: "Build / Team" });
  assert.equal(conduit.status, 201, JSON.stringify(conduit.body));
  assert.equal(conduit.body.cwd, join(await realpath(join(home, "conduits")), "build-team-2"));
  assert.equal(await readFile(join(home, "conduits", "build-team", "keep"), "utf8"), "safe");
  const another = join(home, "another");
  await mkdir(another);
  const cross = await request("/v1/projects", "POST", { cwd: another, name: " build / TEAM " });
  assert.equal(cross.status, 409);
  assert.equal(cross.body.code, "project_name_exists");
  const renameConflict = await request(`/v1/projects/${regular.body.id}`, "PUT", { name: "BUILD / team" });
  assert.equal(renameConflict.status, 409);
  const renamed = await request(`/v1/projects/${conduit.body.id}`, "PUT", { name: "Renamed" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.cwd, conduit.body.cwd);
  const replaced = await request("/v1/conduits", "PUT", { projectId: conduit.body.id, expected: conduit.body.conduit.active, action: "replace" });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.cwd, conduit.body.cwd);
  // Simulate a pre-upgrade workgroups directory; replacement must not migrate it.
  const legacy = await request("/v1/conduits", "POST", { name: "Legacy" });
  assert.equal(legacy.status, 201);
  await mkdir(join(home, "workgroups"));
  const oldPath = join(await realpath(join(home, "workgroups")), "old-id");
  await rename(legacy.body.cwd, oldPath);
  const appdb = new DatabaseSync(join(home, "app.sqlite"));
  try { appdb.prepare("UPDATE projects SET cwd=? WHERE id=?").run(oldPath, legacy.body.id); }
  finally { appdb.close(); }
  const legacyReplace = await request("/v1/conduits", "PUT", { projectId: legacy.body.id, expected: legacy.body.conduit.active, action: "replace" });
  assert.equal(legacyReplace.status, 200, JSON.stringify(legacyReplace.body));
  assert.equal(legacyReplace.body.cwd, oldPath);
  const raceA = join(home, "race-a"), raceB = join(home, "race-b");
  await Promise.all([mkdir(raceA), mkdir(raceB)]);
  const race = await Promise.all([request("/v1/projects", "POST", { cwd: raceA, name: "Race" }), request("/v1/projects", "POST", { cwd: raceB, name: " RACE " })]);
  assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
  console.log("Project name and Conduit directory API tests passed");
} finally {
  if (child.exitCode === null) { child.kill(); await once(child, "exit"); }
  await rm(home, { recursive: true, force: true });
}
