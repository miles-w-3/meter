import { CodemodeSandbox, loadQuickJSWasm, parseCodemodeSource } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { dirname, join } from "node:path";

declare const METER_BUNDLED: boolean;

export function codeMode() {
  const bundled = typeof METER_BUNDLED !== "undefined" && METER_BUNDLED;
  let workers = 0;
  const sandbox = new CodemodeSandbox({
    ...(bundled ? {
      workerUrl: "./conduit-worker.ts",
      get wasm() { return loadQuickJSWasm(join(dirname(process.execPath), "quickjs.wasm")); },
    } : {}),
    memoryLimitBytes: 64 * 1024 * 1024,
    timeoutMs: 60_000,
    acquireWorker() {
      if (workers >= 8) throw new Error("Code mode worker limit reached");
      workers++;
      return () => { workers--; };
    },
  });
  const extension = createCodemodeExtension({ sandbox, models: false });
  const tool = extension.tools!.find(t => t.name === "codemode")!;
  return { ...extension, tools: extension.tools!.map(t => t !== tool ? t : {
    ...tool, execute: ((args, api, ctx) => {
      const { code, options } = parseCodemodeSource((args as { code: string }).code);
      const limits = { timeout_ms: Math.min(options.timeoutMs ?? 60000, 60000),
        max_output_tokens: Math.min(options.maxOutputTokens ?? 4096, 8192) };
      return tool.execute({ code: "// @options: " + JSON.stringify(limits) + "\n" + code }, api, ctx);
    }) as typeof tool.execute,
  }) };
}
