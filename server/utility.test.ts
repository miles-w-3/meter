import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { UtilityTitles } from "./utility.ts";
import { Workspaces } from "./workspaces.ts";

test("utility titles are isolated, opt-in, single-shot and subordinate to manual titles", async t => {
  const db = new Workspaces(":memory:");
  t.after(() => db.db.close());
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const item = models.getModels()[0];
  const settings = { enabled: true, model: { provider: item.provider, modelId: item.id }, thinkingLevel: "low" as const };
  const calls: unknown[] = [];
  const titles = new UtilityTitles(db, {
    getModel: models.getModel.bind(models),
    async completeSimple(_, ctx, opts) {
      calls.push([ctx.messages.length, ctx.messages[0].content, ctx.tools, opts?.reasoning]);
      if (ctx.messages[0].content === "fail") throw new Error("provider unavailable");
      return fauxAssistantMessage("Generated");
    },
  });
  titles.created("old");
  titles.configure(settings);
  assert.equal(titles.reserve("old"), undefined);
  titles.created("manual");
  titles.reserve("manual")!(); // rejected admission
  titles.reserve("manual")!("hello");
  assert.equal(titles.reserve("manual"), undefined);
  db.renameConversation("manual", "Mine");
  await setImmediate();
  assert.deepEqual(calls, [[1, "hello", undefined, "low"]]);
  assert.equal(db.conversationTitle("manual"), "Mine");
  assert.equal(titles.reserve("manual"), undefined);
  titles.created("failed");
  titles.reserve("failed")!("fail");
  await setImmediate();
  assert.equal(titles.pending("failed"), false);
  assert.equal(db.conversationTitle("failed"), undefined);
  titles.created("late");
  titles.reserve("late")!("ignore");
  titles.configure({ ...settings, enabled: false });
  await setImmediate();
  assert.equal(db.conversationTitle("late"), undefined);
});
