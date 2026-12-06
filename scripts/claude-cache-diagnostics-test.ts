import { strict as assert } from "node:assert";
import { canonicalSessionContext } from "../server/claude-code/vendor/src/relay-rewrite.ts";
import {
  replayCacheStatus,
  replayRequestDiagnostics,
  requestLayout,
  type RelayRequestSnapshot,
} from "../server/claude-code/vendor/src/turn-relay.ts";

const text = (value: string, marker = false) => ({
  type: "text",
  text: value,
  ...(marker ? { cache_control: { type: "ephemeral", ttl: "1h" } } : {}),
});
const environment = "<system-reminder>\n# Environment\ntest\n</system-reminder>";
const modelReminder = "<system-reminder>\nYou are powered by the model named Sonnet.\n</system-reminder>";
const date = "<system-reminder>\nToday's date is 2026-11-26.\n</system-reminder>";
const imported = {
  model: "claude-sonnet-5-5",
  messages: [
    { role: "user", content: [text(environment), text(`${modelReminder}\n`), text("hello")] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_01", name: "mcp__custom-tools__bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: [text("tool done\n"), text(date)], cache_control: { type: "ephemeral", ttl: "1h" } }] },
  ],
};
const rawBody = JSON.stringify(imported);
const moved = canonicalSessionContext(rawBody, true);
assert.equal(moved.outcome, "moved");
const baselineLayout = requestLayout(moved.body, "test-beta");
assert.ok(baselineLayout);
const baseline: RelayRequestSnapshot = {
  body: moved.body,
  receivedBody: moved.body,
  layout: baselineLayout,
  completedAtMillis: 1_000,
  sequence: 7,
  usage: { input: 2, output: 10, cacheRead: 300_000, cacheWrite: 1_000, cacheWrite1h: 1_000 },
};
const repaired = replayRequestDiagnostics({
  baseline,
  receivedBody: rawBody,
  rewrittenBody: moved.body,
  betas: "test-beta",
  nowMillis: 2_000,
});
assert.ok(repaired);
assert.ok(repaired.rawDifferenceCount > 0);
assert.equal(repaired.rewrittenDifferenceCount, 0);
assert.equal(repaired.differencesRemovedByRewrite, repaired.rawDifferenceCount);

const incidentPrevious = structuredClone(JSON.parse(moved.body));
incidentPrevious.messages[2].content[0].content = "(mcp__custom-tools__bash completed with no output)";
const incidentBody = JSON.stringify(incidentPrevious);
const incidentLayout = requestLayout(incidentBody, "test-beta");
assert.ok(incidentLayout);
const incidentBaseline: RelayRequestSnapshot = { ...baseline, body: incidentBody, receivedBody: incidentBody, layout: incidentLayout };
const replay = structuredClone(incidentPrevious);
replay.messages[2].content[0].content = [{ type: "text", text: "" }];
replay.messages.push(
  { role: "assistant", content: [{ type: "text", text: "next" }] },
  { role: "user", content: [text("continue", true)] },
);
const divergent = replayRequestDiagnostics({
  baseline: incidentBaseline,
  receivedBody: JSON.stringify(replay),
  rewrittenBody: JSON.stringify(replay),
  betas: "test-beta",
  nowMillis: 20 * 60_000,
});
assert.ok(divergent);
assert.equal(divergent.firstDifference, "messages[2]");
assert.match(divergent.firstDifferencePath ?? "", /content/);
assert.match(divergent.oldShape ?? "", /string/);
assert.match(divergent.newShape ?? "", /array/);
assert.equal(replayCacheStatus(divergent, {
  input: 4,
  output: 100,
  cacheRead: 3_627,
  cacheWrite: 337_467,
  cacheWrite1h: 337_467,
}), "replay_miss");
assert.equal(replayCacheStatus({ ...divergent, baselineAgeMs: 61 * 60_000 }, {
  input: 4,
  output: 100,
  cacheRead: 3_627,
  cacheWrite: 337_467,
  cacheWrite1h: 337_467,
}), undefined, "TTL expiry is not reported as a replay miss");
assert.equal(replayCacheStatus(divergent, {
  input: 2,
  output: 100,
  cacheRead: 300_000,
  cacheWrite: 514,
  cacheWrite1h: 514,
}), "partial_recovery");

console.log("Claude cache diagnostics distinguish repaired rewrites, replay misses, partial recovery and TTL expiry");
