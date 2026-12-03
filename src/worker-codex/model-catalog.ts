import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { ALL_REASONING_EFFORTS } from "../registry/defaults.js";
import type { ModelCapability, ReasoningEffort } from "../shared/types.js";
import { detectExecutableKind, formatWindowsCmdCommand } from "./command-builder.js";

const modelPage = z.object({
  data: z.array(z.object({
    model: z.string().optional(),
    slug: z.string().optional(),
    id: z.string().optional(),
    displayName: z.string().optional(),
    hidden: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    serviceTiers: z.array(z.object({
      id: z.string(),
      name: z.string().default(""),
      description: z.string().default(""),
    })).nullish(),
    additionalSpeedTiers: z.array(z.string()).nullish(),
    defaultReasoningEffort: z.string().nullish(),
    supportedReasoningEfforts: z.array(z.object({
      reasoningEffort: z.string(),
      description: z.string().nullish(),
    })).optional(),
  })),
  nextCursor: z.string().nullish(),
});
const modelConfig = z.object({ config: z.object({ model: z.string().nullish() }) });

function isReasoningEffort(value: string): value is ReasoningEffort {
  return ALL_REASONING_EFFORTS.some((effort) => effort === value);
}

/** Ask the selected CLI for visible models in its active provider and account. */
export async function discoverCodexModels(executablePath: string): Promise<ModelCapability[]> {
  const args = ["app-server", "--listen", "stdio://"];
  const useCmd = process.platform === "win32" && detectExecutableKind(executablePath) === "cmd";
  const child = spawn(
    useCmd ? (process.env.ComSpec || "cmd.exe") : executablePath,
    useCmd ? ["/d", "/s", "/c", formatWindowsCmdCommand(executablePath, args)] : args,
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: useCmd,
    },
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-600);
  });

  let id = 0;
  function send(message: object) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }
  async function request(method: string, params: object): Promise<unknown> {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (;;) {
      const line = await iterator.next();
      if (line.done) {
        throw new Error(`Codex app-server 在响应 ${method} 前关闭。${stderr.trim()}`);
      }
      if (!line.value.trim()) continue;
      const message = JSON.parse(line.value);
      if (message.id !== requestId || message.method) continue;
      if (message.error) {
        throw new Error(`Codex ${method} 失败：${message.error.message ?? message.error.code}`);
      }
      return message.result;
    }
  }

  async function readCatalog() {
    await request("initialize", { clientInfo: { name: "superagent", title: "SuperAgent", version: "0.1.0" } });
    send({ method: "initialized", params: {} });

    const models = new Map<string, ModelCapability>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = modelPage.parse(await request("model/list", { limit: 100, includeHidden: false, cursor }));
      for (const entry of page.data) {
        const model = entry.model?.trim() || entry.slug?.trim() || entry.id?.trim();
        if (!model || entry.hidden || models.has(model)) continue;
        const efforts = new Set<ReasoningEffort>();
        const effortDescriptions: NonNullable<ModelCapability["effortDescriptions"]> = {};
        for (const { reasoningEffort, description } of entry.supportedReasoningEfforts ?? []) {
          if (!isReasoningEffort(reasoningEffort)) continue;
          efforts.add(reasoningEffort);
          if (description?.trim()) effortDescriptions[reasoningEffort] = description.trim();
        }
        const defaultEffort = entry.defaultReasoningEffort;
        models.set(model, {
          id: model,
          label: entry.displayName?.trim() || model,
          serviceTiers: entry.serviceTiers ?? entry.additionalSpeedTiers?.map(speed => ({
            id: speed === "fast" ? "priority" : speed,
            name: speed,
            description: "",
          })),
          supportedEfforts: [...efforts],
          effortDescriptions,
          defaultEffort: defaultEffort && isReasoningEffort(defaultEffort) && efforts.has(defaultEffort)
            ? defaultEffort : null,
          isDefault: entry.isDefault ?? false,
        });
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && seenCursors.has(cursor)) throw new Error("Codex model/list 返回了重复的分页游标。");
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return [...models.values()];
  }

  let deadline: NodeJS.Timeout | undefined;
  let onChildError: ((err: Error) => void) | undefined;
  const failure = new Promise<never>((_, reject) => {
    onChildError = (err: Error) => reject(err);
    child.once("error", onChildError);
    child.stdin.on("error", onChildError);
    deadline = setTimeout(() => reject(new Error("等待 Codex 模型目录超时。")), 15000);
  });
  failure.catch(() => {
    // Prevent unhandled rejection if stdin/child emits an error during teardown.
  });
  try {
    const models = await Promise.race([readCatalog(), failure]);
    // The picker's recommended default can differ from the user's configured model.
    try {
      const reply = await Promise.race([request("config/read", { includeLayers: false }), failure]);
      const selectedModel = modelConfig.parse(reply).config.model?.trim();
      if (selectedModel) {
        for (const model of models) model.isDefault = model.id === selectedModel;
      }
    } catch {
      for (const model of models) model.isDefault = false;
    }
    return models;
  } finally {
    clearTimeout(deadline);
    if (onChildError) {
      child.off("error", onChildError);
      child.stdin.off("error", onChildError);
    }
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    lines.close();
    child.stdin.end();
    // Let the server shut down on EOF. A Windows npm shim may own the actual server process.
    let stop: NodeJS.Timeout | undefined;
    const shutdown = new Promise<void>((resolve) => {
      stop = setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          if (process.platform === "win32") {
            spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              windowsHide: true, stdio: "ignore", timeout: 3000,
            });
          }
          child.kill("SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve();
      }, 350);
    });
    try {
      await Promise.race([closed, shutdown]);
    } finally {
      clearTimeout(stop);
    }
  }
}
