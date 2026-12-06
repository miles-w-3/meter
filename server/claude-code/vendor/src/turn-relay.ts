/**
 * The turn relay: a loopback HTTP route between one CLI process and the
 * Anthropic API (`PI_CLAUDE_CLI_RELAY`).
 *
 * The CLI is launched with `ANTHROPIC_BASE_URL` pointing at
 * `http://127.0.0.1:<port>/relay/<random>`, and the relay forwards what it
 * receives to the official API origin, and nothing else. The CLI keeps its
 * own subscription login: the relay forwards its authorization header as it
 * came and never stores, logs or traces it.
 *
 * In `shadow` mode the relay changes nothing on the wire. It records each
 * request as content-free facts (status, timings, usage, and a layout of
 * hashes showing where requests share a prefix) so the prompt cache can be
 * explained from a trace. `PI_CLAUDE_CLI_RELAY_DUMP=<dir>` also writes each
 * request body to a 0600 file there: conversation content, for debugging
 * only.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Queue, Schema, type Scope } from "effect";
import {
  canonicalSessionContext,
  injectSystemMessages,
  type RewriteOutcome,
  type SystemInjection,
} from "./relay-rewrite.ts";

/** The only origin the relay forwards to. */
const UPSTREAM = new URL("https://api.anthropic.com");

/** Largest request body the relay accepts from the CLI. */
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
/** Longest wait for upstream response headers. */
const UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60 * 1000;
/** Longest upstream silence once a response is streaming. */
const UPSTREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
  "keep-alive",
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "transfer-encoding",
  "keep-alive",
  "content-length",
]);

/** One request the CLI made through the relay, without its content. */
export interface RelayRequestRecord {
  readonly sequence: number;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  /** Set when the request failed in the relay or upstream. */
  readonly failure?: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly ttfbMs: number;
  readonly durationMs: number;
  readonly requestId?: string;
  readonly layout?: RequestLayout;
  readonly usage?: RelayUsage;
  readonly stopReason?: string;
  readonly streamError?: string;
  /** What the rewrites did, when they are on. */
  readonly rewrite?: RewriteOutcome;
  /** pi system messages added to the request. */
  readonly systemMessages?: number;
  /** Comparison with the previous process's last request, content-free. */
  readonly replay?: ReplayDiagnostics;
  /** Classification after cache usage is known. */
  readonly cacheStatus?: "replay_miss" | "provider_miss" | "partial_recovery";
  /** Absolute path of an opt-in exact-content diagnostic bundle. */
  readonly diagnosticBundlePath?: string;
  readonly diagnosticFailure?: string;
}

/** Usage as the API reported it for one response. */
export interface RelayUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
}

/** A completed request retained in memory for the next process replay. */
export interface RelayRequestSnapshot {
  readonly body: string;
  readonly receivedBody: string;
  readonly layout?: RequestLayout;
  readonly completedAtMillis: number;
  readonly sequence: number;
  readonly usage?: RelayUsage;
}

export interface ReplayDiagnostics {
  readonly baselineAgeMs: number;
  readonly cacheTtlMs: number;
  readonly expectedCacheTokens: number;
  readonly rawDifferenceCount: number;
  readonly rewrittenDifferenceCount: number;
  readonly differencesRemovedByRewrite: number;
  readonly firstDifference?: string;
  readonly firstDifferencePath?: string;
  readonly oldShape?: string;
  readonly newShape?: string;
}

/**
 * The shape of a Messages request as hashes: equal hashes at the same
 * position mean the same bytes, so two requests share a cacheable prefix up
 * to their first difference.
 */
export interface RequestLayout {
  readonly model: string;
  readonly maxTokens?: number;
  readonly thinking: string;
  readonly betas: string;
  /** One 8-hex hash per system block. */
  readonly system: ReadonlyArray<string>;
  /** One hash over every tool definition, in order. */
  readonly tools: string;
  readonly toolCount: number;
  /** One hash per message, role-prefixed (`u:`, `a:`). */
  readonly messages: ReadonlyArray<string>;
  /** Where the cache breakpoints are: `s<i>`, `t<i>`, `m<i>.<j>`, with ttl. */
  readonly cacheMarkers: ReadonlyArray<string>;
}

/** A relay in front of one CLI process. */
export interface TurnRelay {
  /** The `ANTHROPIC_BASE_URL` for the CLI. */
  readonly baseUrl: string;
  /** Every finished request, in order. */
  readonly records: Queue.Dequeue<RelayRequestRecord>;
  /** Last completed Messages request, retained only in memory. */
  readonly latestRequest: () => RelayRequestSnapshot | undefined;
  /** pi's later system messages, added to every request from now on (rewrite only). */
  readonly setSystemMessages: (injections: ReadonlyArray<SystemInjection>) => void;
}

// ---- request layout ----------------------------------------------------------

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const MessagesRequest = Schema.Struct({
  model: Schema.optional(Schema.String),
  max_tokens: Schema.optional(Schema.Number),
  thinking: Schema.optional(UnknownRecord),
  system: Schema.optional(Schema.Union([Schema.String, Schema.Array(UnknownRecord)])),
  tools: Schema.optional(Schema.Array(UnknownRecord)),
  messages: Schema.optional(
    Schema.Array(
      Schema.Struct({
        role: Schema.String,
        content: Schema.Union([Schema.String, Schema.Array(UnknownRecord)]),
      }),
    ),
  ),
});
const decodeMessagesRequest = Schema.decodeUnknownOption(Schema.fromJsonString(MessagesRequest));

/** A value's hash with its `cache_control` left out, so markers do not change it. */
const shortHash = (value: unknown): string =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (key, inner: unknown) => (key === "cache_control" ? undefined : inner)),
    )
    .digest("hex")
    .slice(0, 8);

const cacheMarker = (block: Record<string, unknown>): string | undefined => {
  const control = block["cache_control"];
  if (typeof control !== "object" || control === null) return undefined;
  const ttl = (control as Record<string, unknown>)["ttl"];
  return typeof ttl === "string" ? ttl : "5m";
};

/** The layout of a Messages request body, or none if it is not one. */
export const requestLayout = (body: string, betas: string): RequestLayout | undefined => {
  const decoded = decodeMessagesRequest(body);
  if (decoded._tag === "None") return undefined;
  const request = decoded.value;
  const markers: string[] = [];
  const systemBlocks =
    typeof request.system === "string"
      ? [{ type: "text", text: request.system }]
      : (request.system ?? []);
  systemBlocks.forEach((block, index) => {
    const ttl = cacheMarker(block);
    if (ttl !== undefined) markers.push(`s${index}:${ttl}`);
  });
  const tools = request.tools ?? [];
  tools.forEach((tool, index) => {
    const ttl = cacheMarker(tool);
    if (ttl !== undefined) markers.push(`t${index}:${ttl}`);
  });
  const messages = request.messages ?? [];
  messages.forEach((message, index) => {
    if (typeof message.content === "string") return;
    message.content.forEach((block, inner) => {
      const ttl = cacheMarker(block);
      if (ttl !== undefined) markers.push(`m${index}.${inner}:${ttl}`);
    });
  });
  return {
    model: request.model ?? "",
    ...(request.max_tokens !== undefined ? { maxTokens: request.max_tokens } : {}),
    thinking: typeof request.thinking?.["type"] === "string" ? request.thinking["type"] : "none",
    betas,
    system: systemBlocks.map(shortHash),
    tools: shortHash(tools),
    toolCount: tools.length,
    messages: messages.map(
      (message) => `${message.role.slice(0, 1)}:${shortHash(message.content)}`,
    ),
    cacheMarkers: markers,
  };
};

interface RequestDifference {
  readonly count: number;
  readonly first?: string;
  readonly path?: string;
  readonly oldShape?: string;
  readonly newShape?: string;
}

const withoutCacheControl = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "cache_control")
      .map(([key, inner]) => [key, withoutCacheControl(inner)]),
  );
};

const valueShape = (value: unknown): string => {
  if (typeof value === "string") return `string(${Buffer.byteLength(value, "utf8")} bytes)`;
  if (Array.isArray(value)) return `array(${value.length})`;
  if (value === null) return "null";
  return typeof value;
};

const firstValueDifference = (
  oldValue: unknown,
  newValue: unknown,
  path: string,
): { path: string; oldShape: string; newShape: string } | undefined => {
  const oldClean = withoutCacheControl(oldValue);
  const newClean = withoutCacheControl(newValue);
  if (Object.is(oldClean, newClean)) return undefined;
  if (Array.isArray(oldClean) && Array.isArray(newClean)) {
    const length = Math.min(oldClean.length, newClean.length);
    for (let index = 0; index < length; index++) {
      const difference = firstValueDifference(oldClean[index], newClean[index], `${path}[${index}]`);
      if (difference !== undefined) return difference;
    }
    if (oldClean.length === newClean.length) return undefined;
  } else if (
    typeof oldClean === "object" && oldClean !== null &&
    typeof newClean === "object" && newClean !== null
  ) {
    const oldRecord = oldClean as Record<string, unknown>;
    const newRecord = newClean as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(oldRecord), ...Object.keys(newRecord)])].sort();
    for (const key of keys) {
      if (!(key in oldRecord) || !(key in newRecord))
        return { path: `${path}.${key}`, oldShape: valueShape(oldRecord[key]), newShape: valueShape(newRecord[key]) };
      const difference = firstValueDifference(oldRecord[key], newRecord[key], `${path}.${key}`);
      if (difference !== undefined) return difference;
    }
    return undefined;
  }
  return { path, oldShape: valueShape(oldClean), newShape: valueShape(newClean) };
};

const parseRequest = (body: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(body) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
};

const compareRequests = (
  baselineBody: string,
  baseline: RequestLayout | undefined,
  candidateBody: string,
  candidate: RequestLayout | undefined,
): RequestDifference => {
  if (baseline === undefined || candidate === undefined) return { count: 0 };
  let count = 0;
  let first: string | undefined;
  const note = (path: string) => {
    count++;
    first ??= path;
  };
  if (baseline.model !== candidate.model) note("model");
  if (baseline.maxTokens !== candidate.maxTokens) note("max_tokens");
  if (baseline.thinking !== candidate.thinking) note("thinking");
  if (baseline.betas !== candidate.betas) note("betas");
  if (baseline.tools !== candidate.tools) note("tools");
  const systemLength = Math.max(baseline.system.length, candidate.system.length);
  for (let index = 0; index < systemLength; index++)
    if (baseline.system[index] !== candidate.system[index]) note(`system[${index}]`);
  // A replay legitimately appends the new turn. Only compare the old prefix.
  for (let index = 0; index < baseline.messages.length; index++)
    if (baseline.messages[index] !== candidate.messages[index]) note(`messages[${index}]`);

  if (first === undefined) return { count };
  const oldRequest = parseRequest(baselineBody);
  const newRequest = parseRequest(candidateBody);
  if (oldRequest === undefined || newRequest === undefined) return { count, first };
  const messageMatch = /^messages\[(\d+)\]$/.exec(first);
  const oldValue = messageMatch === null
    ? oldRequest[first]
    : (oldRequest["messages"] as unknown[] | undefined)?.[Number(messageMatch[1])];
  const newValue = messageMatch === null
    ? newRequest[first]
    : (newRequest["messages"] as unknown[] | undefined)?.[Number(messageMatch[1])];
  const detail = firstValueDifference(oldValue, newValue, first);
  return {
    count,
    first,
    ...(detail !== undefined
      ? { path: detail.path, oldShape: detail.oldShape, newShape: detail.newShape }
      : {}),
  };
};

const cacheTtlMillis = (layout: RequestLayout | undefined): number => {
  const ttl = layout?.cacheMarkers.at(-1)?.split(":").at(-1);
  const match = /^(\d+)(m|h)$/.exec(ttl ?? "");
  if (match === null) return 5 * 60_000;
  const amount = Number(match[1]);
  return amount * (match[2] === "h" ? 60 * 60_000 : 60_000);
};

/** Compare a raw and rewritten replay with the previous process request. */
export const replayRequestDiagnostics = (options: {
  readonly baseline: RelayRequestSnapshot;
  readonly receivedBody: string;
  readonly rewrittenBody: string;
  readonly betas: string;
  readonly nowMillis: number;
}): ReplayDiagnostics | undefined => {
  if (options.baseline.layout === undefined) return undefined;
  const receivedLayout = requestLayout(options.receivedBody, options.betas);
  const rewrittenLayout = requestLayout(options.rewrittenBody, options.betas);
  const raw = compareRequests(
    options.baseline.body,
    options.baseline.layout,
    options.receivedBody,
    receivedLayout,
  );
  const rewritten = compareRequests(
    options.baseline.body,
    options.baseline.layout,
    options.rewrittenBody,
    rewrittenLayout,
  );
  return {
    baselineAgeMs: Math.max(0, options.nowMillis - options.baseline.completedAtMillis),
    cacheTtlMs: cacheTtlMillis(options.baseline.layout),
    expectedCacheTokens:
      (options.baseline.usage?.cacheRead ?? 0) + (options.baseline.usage?.cacheWrite ?? 0),
    rawDifferenceCount: raw.count,
    rewrittenDifferenceCount: rewritten.count,
    differencesRemovedByRewrite: Math.max(0, raw.count - rewritten.count),
    ...(rewritten.first !== undefined ? { firstDifference: rewritten.first } : {}),
    ...(rewritten.path !== undefined ? { firstDifferencePath: rewritten.path } : {}),
    ...(rewritten.oldShape !== undefined ? { oldShape: rewritten.oldShape } : {}),
    ...(rewritten.newShape !== undefined ? { newShape: rewritten.newShape } : {}),
  };
};

export const replayCacheStatus = (
  replay: ReplayDiagnostics,
  usage: RelayUsage,
): RelayRequestRecord["cacheStatus"] => {
  const withinTtl = replay.baselineAgeMs < replay.cacheTtlMs;
  const expected = replay.expectedCacheTokens;
  const substantialWrite = usage.cacheWrite >= 10_000;
  const poorRead = expected > 0 && usage.cacheRead < expected / 2;
  if (withinTtl && substantialWrite && poorRead)
    return replay.rewrittenDifferenceCount > 0 ? "replay_miss" : "provider_miss";
  if (replay.rewrittenDifferenceCount > 0 && expected > 0 && usage.cacheRead >= expected / 2)
    return "partial_recovery";
  return undefined;
};

// ---- response capture --------------------------------------------------------

const UsageFields = Schema.Struct({
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  cache_read_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
  cache_creation_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
  cache_creation: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ ephemeral_1h_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)) }),
    ),
  ),
});
const SseEvent = Schema.Struct({
  type: Schema.String,
  message: Schema.optional(Schema.Struct({ usage: Schema.optional(UsageFields) })),
  usage: Schema.optional(UsageFields),
  delta: Schema.optional(
    Schema.Struct({ stop_reason: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
  error: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String) })),
});
const decodeSseEvent = Schema.decodeUnknownOption(Schema.fromJsonString(SseEvent));

/** Reads usage and the stop reason from an SSE stream as it passes. */
const sseCapture = () => {
  const decoder = new TextDecoder();
  let pending = "";
  let usage: RelayUsage | undefined;
  let stopReason: string | undefined;
  let streamError: string | undefined;

  const merge = (fields: typeof UsageFields.Type) => {
    const previous = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
    usage = {
      input: fields.input_tokens ?? previous.input,
      output: fields.output_tokens ?? previous.output,
      cacheRead: fields.cache_read_input_tokens ?? previous.cacheRead,
      cacheWrite: fields.cache_creation_input_tokens ?? previous.cacheWrite,
      cacheWrite1h: fields.cache_creation?.ephemeral_1h_input_tokens ?? previous.cacheWrite1h,
    };
  };

  const consume = () => {
    while (true) {
      const match = /\r?\n\r?\n/.exec(pending);
      if (match === null) return;
      const frame = pending.slice(0, match.index);
      pending = pending.slice(match.index + match[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data.length === 0) continue;
      const event = decodeSseEvent(data);
      if (event._tag === "None") continue;
      const { type } = event.value;
      if (type === "message_start" && event.value.message?.usage !== undefined)
        merge(event.value.message.usage);
      else if (type === "message_delta") {
        if (event.value.usage !== undefined) merge(event.value.usage);
        if (typeof event.value.delta?.stop_reason === "string")
          stopReason = event.value.delta.stop_reason;
      } else if (type === "error") streamError = event.value.error?.type ?? "error";
    }
  };

  return {
    feed: (chunk: Buffer) => {
      pending += decoder.decode(chunk, { stream: true });
      consume();
    },
    finish: () => {
      pending += decoder.decode();
      consume();
      return { usage, stopReason, streamError };
    },
  };
};

// ---- the server --------------------------------------------------------------

/** Where this relay dumps request bodies, under the dump root if one is set. */
const dumpDirectory = (root: string | undefined, label: string): string | undefined => {
  if (root === undefined) return undefined;
  const directory = join(root, label);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
};

const readBody = (request: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new Error("RequestTooLarge"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });

const headerText = (value: string | ReadonlyArray<string> | undefined): string =>
  value === undefined ? "" : typeof value === "string" ? value : value.join(",");

export interface TurnRelayOptions {
  /** Names the dump directory, when dumping is on. */
  readonly label: string;
  /** `PI_CLAUDE_CLI_RELAY_DUMP`: where request bodies are written. */
  readonly dumpRoot: string | undefined;
  /** Apply the request rewrites of `src/relay-rewrite.ts`. */
  readonly rewrite: boolean;
  readonly dateOverride?: () => boolean;
  readonly cacheDiagnostics?: () => boolean;
  readonly replayBaseline?: RelayRequestSnapshot;
}

const cacheDiagnosticsRoot = (): string => {
  const configured = process.env.XDG_STATE_HOME?.trim();
  const state = configured !== undefined && configured.length > 0
    ? configured
    : join(homedir(), ".local", "state");
  return resolve(state, "pi-claude-cli", "cache-diagnostics");
};

const writeDiagnosticBundle = (options: {
  readonly label: string;
  readonly baseline: RelayRequestSnapshot;
  readonly replayBody: string;
  readonly receivedBody: string;
  readonly record: Omit<RelayRequestRecord, "diagnosticBundlePath" | "diagnosticFailure">;
}): string => {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const directory = resolve(cacheDiagnosticsRoot(), `${stamp}_${options.label}_${options.record.sequence}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "previous.json"), options.baseline.body, { mode: 0o600 });
  writeFileSync(join(directory, "replay.json"), options.replayBody, { mode: 0o600 });
  if (options.receivedBody !== options.replayBody)
    writeFileSync(join(directory, "replay.cli"), options.receivedBody, { mode: 0o600 });
  writeFileSync(
    join(directory, "manifest.json"),
    `${JSON.stringify({
      createdAt: new Date().toISOString(),
      previousSequence: options.baseline.sequence,
      replaySequence: options.record.sequence,
      replay: options.record.replay,
      cacheStatus: options.record.cacheStatus,
      usage: options.record.usage,
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return directory;
};

/**
 * Start a relay for one CLI process, closed with the scope: open sockets are
 * destroyed and the port released.
 */
export const startTurnRelay = ({
  label,
  dumpRoot,
  rewrite,
  dateOverride,
  cacheDiagnostics,
  replayBaseline,
}: TurnRelayOptions): Effect.Effect<TurnRelay, Error, Scope.Scope> =>
  Effect.gen(function* () {
    const records = yield* Queue.unbounded<RelayRequestRecord>();
    const route = `/relay/${randomBytes(24).toString("base64url")}`;
    const sockets = new Set<{ destroy: () => void }>();
    const dump = dumpDirectory(dumpRoot, label);
    let sequence = 0;
    let systemMessages: ReadonlyArray<SystemInjection> = [];
    let latestRequest: RelayRequestSnapshot | undefined;
    let baselineCompared = false;

    const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
      const startedAt = Date.now();
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      // Only the CLI, on the secret route; never a browser.
      if (!url.pathname.startsWith(`${route}/`) || request.headers.origin !== undefined) {
        response.writeHead(404).end();
        return;
      }
      const path = url.pathname.slice(route.length);
      const number = ++sequence;
      const base = { sequence: number, method: request.method ?? "GET", path };
      let requestBytes = 0;
      let responseBytes = 0;
      let ttfbMs = 0;
      let layout: RequestLayout | undefined;
      let replay: ReplayDiagnostics | undefined;
      let upstream: http.ClientRequest | undefined;
      let rewriteOutcome: RewriteOutcome | undefined;
      let injected = 0;
      try {
        let body = await readBody(request);
        const received = body;
        const receivedText = received.toString("utf8");
        const betas = headerText(request.headers["anthropic-beta"]);
        if (rewrite && path === "/v1/messages") {
          const rewritten = canonicalSessionContext(body.toString("utf8"), dateOverride?.());
          rewriteOutcome = rewritten.outcome;
          let text = rewritten.body;
          const withSystem = injectSystemMessages(text, systemMessages);
          injected = withSystem.injected;
          text = withSystem.body;
          if (rewritten.outcome === "moved" || injected > 0) body = Buffer.from(text, "utf8");
        }
        requestBytes = body.length;
        const bodyText = body.toString("utf8");
        if (path === "/v1/messages") layout = requestLayout(bodyText, betas);
        if (path === "/v1/messages" && !baselineCompared && replayBaseline !== undefined) {
          baselineCompared = true;
          replay = replayRequestDiagnostics({
            baseline: replayBaseline,
            receivedBody: receivedText,
            rewrittenBody: bodyText,
            betas,
            nowMillis: startedAt,
          });
        }
        if (dump !== undefined) {
          // What was sent, and what the CLI sent when the rewrites changed it.
          const name = `${String(number).padStart(4, "0")}${path.replaceAll("/", "_")}`;
          writeFileSync(join(dump, `${name}.json`), body, { mode: 0o600 });
          if (received !== body)
            writeFileSync(join(dump, `${name}.cli`), received, { mode: 0o600 });
        }

        const headers: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(request.headers))
          if (value !== undefined && !STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()))
            headers[name] = value;
        headers["accept-encoding"] = "identity";
        headers["content-length"] = body.length;

        const outgoing = https.request({
          protocol: UPSTREAM.protocol,
          hostname: UPSTREAM.hostname,
          method: request.method,
          path: `${path}${url.search}`,
          headers,
        });
        upstream = outgoing;
        sockets.add(outgoing);
        const headersTimer = setTimeout(
          () => outgoing.destroy(new Error("UpstreamHeadersTimeout")),
          UPSTREAM_HEADERS_TIMEOUT_MS,
        );
        const upstreamResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
          outgoing.once("response", resolve);
          outgoing.once("error", reject);
          outgoing.end(body);
        }).finally(() => clearTimeout(headersTimer));
        sockets.add(upstreamResponse);
        ttfbMs = Date.now() - startedAt;
        outgoing.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () =>
          outgoing.destroy(new Error("UpstreamIdleTimeout")),
        );

        const status = upstreamResponse.statusCode ?? 502;
        const responseHeaders: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(upstreamResponse.headers))
          if (value !== undefined && !STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()))
            responseHeaders[name] = value;
        response.writeHead(status, responseHeaders);
        const streaming = headerText(upstreamResponse.headers["content-type"]).includes(
          "text/event-stream",
        );
        const capture = sseCapture();
        for await (const raw of upstreamResponse) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
          responseBytes += chunk.length;
          if (streaming) capture.feed(chunk);
          if (!response.write(chunk))
            await new Promise<void>((resolve, reject) => {
              response.once("drain", resolve);
              response.once("close", () => reject(new Error("DownstreamClosed")));
            });
        }
        response.end();
        const captured: {
          usage?: RelayUsage;
          stopReason?: string;
          streamError?: string;
        } = streaming ? capture.finish() : {};
        const requestId = headerText(upstreamResponse.headers["request-id"]);
        const cacheStatus = replay !== undefined && captured.usage !== undefined
          ? replayCacheStatus(replay, captured.usage)
          : undefined;
        const completedAtMillis = Date.now();
        const recordWithoutBundle: Omit<RelayRequestRecord, "diagnosticBundlePath" | "diagnosticFailure"> = {
          ...base,
          status,
          requestBytes,
          responseBytes,
          ttfbMs,
          durationMs: completedAtMillis - startedAt,
          ...(requestId.length > 0 ? { requestId } : {}),
          ...(layout !== undefined ? { layout } : {}),
          ...(rewriteOutcome !== undefined ? { rewrite: rewriteOutcome } : {}),
          ...(injected > 0 ? { systemMessages: injected } : {}),
          ...(replay !== undefined ? { replay } : {}),
          ...(cacheStatus !== undefined ? { cacheStatus } : {}),
          ...captured,
        };
        let diagnosticBundlePath: string | undefined;
        let diagnosticFailure: string | undefined;
        if (
          cacheStatus === "replay_miss" && cacheDiagnostics?.() === true &&
          replayBaseline !== undefined
        ) {
          try {
            diagnosticBundlePath = writeDiagnosticBundle({
              label,
              baseline: replayBaseline,
              replayBody: bodyText,
              receivedBody: receivedText,
              record: recordWithoutBundle,
            });
          } catch (error) {
            diagnosticFailure = error instanceof Error ? error.message : String(error);
          }
        }
        const record: RelayRequestRecord = {
          ...recordWithoutBundle,
          ...(diagnosticBundlePath !== undefined ? { diagnosticBundlePath } : {}),
          ...(diagnosticFailure !== undefined ? { diagnosticFailure } : {}),
        };
        if (path === "/v1/messages" && status >= 200 && status < 300) {
          latestRequest = {
            body: bodyText,
            receivedBody: receivedText,
            layout,
            completedAtMillis,
            sequence: number,
            ...(captured.usage !== undefined ? { usage: captured.usage } : {}),
          };
        }
        Queue.offerUnsafe(records, record);
      } catch (error) {
        const failure = error instanceof Error ? error.message || error.name : "UnknownError";
        if (!response.headersSent) response.writeHead(502).end();
        else response.destroy();
        Queue.offerUnsafe(records, {
          ...base,
          status: 502,
          failure,
          requestBytes,
          responseBytes,
          ttfbMs,
          durationMs: Date.now() - startedAt,
          ...(layout !== undefined ? { layout } : {}),
        });
      } finally {
        if (upstream !== undefined) sockets.delete(upstream);
      }
    };

    const server = yield* Effect.acquireRelease(
      Effect.callback<http.Server, Error>((resume) => {
        const created = http.createServer((request, response) => {
          sockets.add(request.socket);
          request.socket.once("close", () => sockets.delete(request.socket));
          void handle(request, response);
        });
        created.once("error", (error) => resume(Effect.fail(error)));
        created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
      }),
      (created) =>
        Effect.callback<void>((resume) => {
          for (const socket of sockets) socket.destroy();
          sockets.clear();
          created.close(() => resume(Effect.void));
        }),
    );
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}${route}`,
      records,
      latestRequest: () => latestRequest,
      setSystemMessages: (injections) => {
        systemMessages = injections;
      },
    };
  });
