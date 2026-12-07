import { strict as assert } from "node:assert";
import type { Message } from "@earendil-works/pi-ai";
import { structuredReplay } from "../server/claude-code/vendor/src/pi-context.ts";

const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() }) as unknown as Message;
const assistantTool = (id: string, name: string): Message => ({
  role: "assistant",
  provider: "pi-claude-cli",
  model: "claude-opus-5-5",
  stopReason: "toolUse",
  content: [{ type: "toolCall", id, name, arguments: {} }],
  usage: {},
  timestamp: Date.now(),
}) as unknown as Message;
const result = (id: string, name: string, content: unknown, isError = false): Message => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content,
  isError,
  timestamp: Date.now(),
}) as unknown as Message;

const toolResultContent = (messages: Message[]) => {
  const frames = structuredReplay(messages, "claude-opus-5-5");
  assert.ok(frames);
  const frame = frames.find((candidate) => candidate.kind === "user" && candidate.content.some((block) => block.type === "tool_result"));
  assert.ok(frame && frame.kind === "user");
  const block = frame.content.find((candidate) => candidate.type === "tool_result");
  assert.ok(block && block.type === "tool_result");
  return block.content;
};

assert.equal(
  toolResultContent([
    user("start"),
    assistantTool("call-empty", "bash"),
    result("call-empty", "bash", [{ type: "text", text: "" }]),
    user("continue"),
  ]),
  "(mcp__custom-tools__bash completed with no output)",
  "an empty replayed result uses Claude Code's live placeholder",
);

assert.equal(
  toolResultContent([
    user("start"),
    assistantTool("call-whitespace", "bash"),
    result("call-whitespace", "bash", [{ type: "text", text: "\n\n" }]),
    user("continue"),
  ]),
  "(mcp__custom-tools__bash completed with no output)",
  "a whitespace-only replayed result uses Claude Code's live placeholder",
);

assert.equal(
  toolResultContent([
    user("start"),
    assistantTool("call-error", "bash"),
    result("call-error", "bash", [
      { type: "text", text: "Unauthorized\n" },
      { type: "text", text: "<harness>\n[error] Command exited with code 1\n</harness>" },
    ], true),
    user("continue"),
  ]),
  "Unauthorized\n\n<harness>\n[error] Command exited with code 1\n</harness>",
  "multiple text blocks use the live one-newline join and string shape",
);

assert.deepEqual(
  toolResultContent([
    user("start"),
    assistantTool("call-text", "read"),
    result("call-text", "read", [{ type: "text", text: "one block" }]),
    user("continue"),
  ]),
  [{ type: "text", text: "one block" }],
  "one ordinary block remains structured",
);

assert.deepEqual(
  toolResultContent([
    user("start"),
    assistantTool("call-image", "read"),
    result("call-image", "read", [
      { type: "text", text: "caption" },
      { type: "image", mimeType: "image/png", data: "AA==" },
    ]),
    user("continue"),
  ]),
  [
    { type: "text", text: "caption" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
  ],
  "mixed text and image results stay structured",
);

console.log("Claude structured replay matches live empty and multi-text tool-result serialization");
