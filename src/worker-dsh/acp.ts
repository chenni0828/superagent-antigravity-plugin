import { execFile, spawn } from "node:child_process";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ModelCapability, ReasoningEffort } from "../shared/types.js";
import { ALL_REASONING_EFFORTS } from "../registry/defaults.js";

export interface DshCommand {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function findDshCommand(configured: string, env = process.env): DshCommand {
  const windows = process.platform === "win32";
  const programs = windows ? ["dsh.exe", "dsh.cmd"] : ["dsh"];
  const search = (env.PATH ?? "").split(path.delimiter).filter(directory => path.isAbsolute(directory))
    .flatMap(directory => programs.map(program => path.join(directory, program)));
  if (windows) {
    const roots = [
      path.join(env.USERPROFILE || homedir(), "AppData", "Local", "Programs"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
      env.ProgramFiles,
    ];
    for (const root of roots) if (root) search.push(path.join(root, "DeepSeek Harness", "DeepSeek Harness.exe"));
  }
  const override = configured || env.SUPERAGENT_DSH_PATH;
  if (override && !path.isAbsolute(override)) throw new Error("DSH 启动路径必须是绝对路径。");
  const candidates = override ? [override] : search;
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    if (windows) {
      const bundledShim = candidate.replaceAll("\\", "/").toLowerCase().endsWith("/resources/runtime/cli/bin/dsh.cmd");
      const desktop = bundledShim ? path.resolve(path.dirname(candidate), "..", "..", "..", "..", "DeepSeek Harness.exe") : candidate;
      if (path.basename(desktop).toLowerCase() === "deepseek harness.exe") {
        const entry = path.join(path.dirname(desktop), "resources", "app.asar", "dsh",
          "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
        if (existsSync(desktop) && existsSync(path.join(path.dirname(desktop), "resources", "app.asar"))) {
          return { executable: desktop, args: ["--expose-internals", entry], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
        }
        continue;
      }
      if (path.basename(candidate).toLowerCase() === "dsh.cmd") {
        const packagePath = path.join(path.dirname(candidate), "node_modules", "@deepseek-ai", "dsh");
        try {
          const manifest = JSON.parse(readFileSync(path.join(packagePath, "package.json"), "utf8"));
          const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.dsh;
          if (manifest.name === "@deepseek-ai/dsh" && typeof bin === "string") {
            const entry = path.resolve(packagePath, bin);
            const relative = path.relative(packagePath, entry);
            if (relative && !relative.startsWith("..") && !path.isAbsolute(relative) && statSync(entry).isFile()) {
              return { executable: process.execPath, args: [entry], env };
            }
          }
        } catch {
          // A generic cmd shim is not executable directly without a verified launcher.
        }
        continue;
      }
      if (path.extname(candidate).toLowerCase() !== ".exe") continue;
    } else if (!(statSync(candidate).mode & (constants.S_IXUSR | constants.S_IXGRP | constants.S_IXOTH))) {
      continue;
    }
    return { executable: candidate, args: [], env };
  }
  throw new Error("未发现可运行的 DSH CLI。可在 host-config.json 指定 dshExecutable。");
}

export async function readDshVersion(spec: DshCommand, cwd: string): Promise<string> {
  const { stdout } = await promisify(execFile)(spec.executable, [...spec.args, "--version"], {
    cwd, env: spec.env, windowsHide: true, timeout: 5_000, maxBuffer: 16_384,
  });
  const version = stdout.match(/\b\d+\.\d+\.\d+[-+\w.]*/)?.[0];
  if (!version) throw new Error("DSH CLI 未回报有效版本。");
  return version;
}

export const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

interface ModelChoice { value: string; label: string }
function choices(value: unknown, group = ""): ModelChoice[] {
  return asArray(value).flatMap(raw => {
    const item = asRecord(raw);
    const label = typeof item.name === "string" ? item.name : "";
    if (typeof item.value === "string" && item.value) {
      return [{ value: item.value, label: label ? (group ? `${label} · ${group}` : label) : item.value }];
    }
    return choices(item.options, label || group);
  });
}

export function parseCatalog(state: unknown): ModelCapability[] {
  const fields = asArray(asRecord(state).configOptions).map(asRecord);
  const option = fields.find(item => item.id === "model");
  const effort = fields.find(item => item.id === "reasoning_effort");
  const supported = choices(effort?.options).map(item => item.value)
    .filter((value): value is ReasoningEffort => ALL_REASONING_EFFORTS.some(item => item === value));
  const selected = new Set<string>();
  return choices(option?.options).flatMap(({ value, label }) => {
    if (selected.has(value)) return [];
    selected.add(value);
    const isDefault = value === option?.currentValue;
    return [{
      id: value,
      label,
      supportedEfforts: isDefault ? supported : [],
      defaultEffort: isDefault ? supported.find(item => item === effort?.currentValue) ?? null : null,
      isDefault,
    }];
  });
}

export class DshAcp {
  public readonly child;
  public readonly exited: Promise<void>;
  private input = "";
  private stderr = "";
  private nextId = 0;
  private stopped = false;
  private readonly requests = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timeout: NodeJS.Timeout;
  }>();

  constructor(spec: DshCommand, cwd: string, patch: string, onUpdate: (params: unknown) => void = () => {}) {
    this.child = spawn(spec.executable, [...spec.args, "--patch", patch, "--profile", "acp"], {
      cwd, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe",
      env: { ...spec.env, DSH_PERMISSION_MODE: "read-only", DSH_TELEMETRY_DISABLED: "1" },
    });
    this.exited = new Promise(resolve => this.child.once("close", () => resolve()));
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.input += chunk;
      let newline = this.input.indexOf("\n");
      while (newline !== -1) {
        const line = this.input.slice(0, newline);
        this.input = this.input.slice(newline + 1);
        if (line.trim()) {
          try {
            if (line.length > 4_000_000) throw new Error("DSH ACP 数据帧超过限制。");
            this.handleLine(line, onUpdate);
          } catch (error) {
            this.fail(error as Error);
            this.child.stdin.end();
            return;
          }
        }
        newline = this.input.indexOf("\n");
      }
      if (this.input.length > 4_000_000) {
        this.input = "";
        this.fail(new Error("DSH ACP 数据帧超过限制。"));
        this.child.stdin.end();
      }
    });
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-2048); });
    this.child.once("error", error => this.fail(error));
    this.child.stdin.on("error", error => this.fail(error));
    this.child.once("close", code => this.fail(new Error(`DSH ACP 连接已关闭（${code ?? "signal"}）${this.stderr ? "：" + this.stderr.trim() : ""}`)));
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error("DSH ACP 连接已关闭。"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`DSH ${method} 超时。`));
      }, timeoutMs);
      this.requests.set(id, { resolve, reject, timeout });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async open(cwd: string): Promise<{ id: string; state: unknown }> {
    const hello = asRecord(await this.request("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "superagent", version: "1" } }));
    if (hello.protocolVersion !== 1) throw new Error("当前 DSH 不支持 ACP v1。");
    const state = asRecord(await this.request("session/new", { cwd, mcpServers: [] }));
    if (typeof state.sessionId !== "string" || !state.sessionId) throw new Error("DSH 未确认会话。");
    return { id: state.sessionId, state };
  }

  async close(sessionId?: string): Promise<void> {
    if (sessionId && !this.stopped) {
      await this.request("session/close", { sessionId }, 3_000).catch(() => {});
    }
    this.child.stdin.end();
    let deadline: NodeJS.Timeout | undefined;
    await Promise.race([this.exited, new Promise(resolve => { deadline = setTimeout(resolve, 3_000); })]);
    clearTimeout(deadline);
    if (this.child.exitCode === null && this.child.signalCode === null) await this.terminate();
  }

  async terminate(sessionId?: string): Promise<void> {
    const pid = this.child.pid;
    if (!pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    if (sessionId && !this.stopped && !this.child.stdin.writableEnded) {
      this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      this.disconnect();
      let grace: NodeJS.Timeout | undefined;
      const exited = await Promise.race([this.exited.then(() => true), new Promise<false>(resolve => {
        grace = setTimeout(() => resolve(false), 750);
      })]);
      clearTimeout(grace);
      if (exited || this.child.exitCode !== null || this.child.signalCode !== null) return;
    }
    if (process.platform === "win32") {
      await promisify(execFile)("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true, timeout: 4_000,
      }).catch(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
      });
    } else {
      try { process.kill(-pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.exited, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("无法确认 DSH 执行进程已结束。")), 5_000);
      })]);
    } finally {
      clearTimeout(deadline);
    }
  }

  disconnect(): void {
    this.child.stdin.end();
  }

  private write(frame: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private handleLine(line: string, onUpdate: (params: unknown) => void): void {
    const message = asRecord(JSON.parse(line));
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (message.method === "session/request_permission") {
          this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
        } else {
          this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unsupported client request" } });
        }
      } else if (message.method === "session/update") {
        onUpdate(message.params);
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const request = this.requests.get(message.id);
    if (!request) return;
    this.requests.delete(message.id);
    clearTimeout(request.timeout);
    if (message.error) {
      const error = asRecord(message.error);
      const detail = asRecord(error.data).details;
      request.reject(new Error([error.message, detail].filter(item => typeof item === "string").join(" · ").slice(0, 1024)));
    } else {
      request.resolve(message.result);
    }
  }

  private fail(error: Error): void {
    this.stopped = true;
    for (const request of this.requests.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.requests.clear();
  }
}
