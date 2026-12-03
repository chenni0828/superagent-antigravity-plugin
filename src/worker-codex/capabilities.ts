import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { SuperAgentConfig, TicketRecord } from "../shared/types.js";
import { storedConfig } from "../registry/store.js";
import { formatWindowsCmdCommand } from "./command-builder.js";
import { cacheEnvironment } from "./run-cache.js";
import { canonicalPath } from "../workspace/worktree.js";

const execute = promisify(execFile);
export const capabilityNames = ["search", "cache", "git", "node", "cargo", "cargo-registry", "java", "clang", "ndk-clang", "adb", "kotlinc"] as const;
type Capability = typeof capabilityNames[number];
type Sandbox = SuperAgentConfig["codexSandbox"];
interface Observation {
  capability: Capability;
  profileId: string;
  workspaceRoot: string;
  conversationId: string;
  sandbox: Sandbox;
  available: boolean;
  detail: string;
  checkedAt: string;
  networkAccess: boolean;
  program?: string;
  runId?: string;
}

function record(storage: SuperAgentDatabase, value: Observation) {
  const key = createHash("sha256").update(JSON.stringify([value.workspaceRoot, value.profileId, value.conversationId, value.sandbox, value.capability])).digest("hex");
  storage.db.prepare("INSERT OR REPLACE INTO kv_settings VALUES(?,?,?)").run("capability:" + key, JSON.stringify(value), value.checkedAt);
}

export function recordSandboxFailure(storage: SuperAgentDatabase, ticket: TicketRecord, runId: string,
  sandbox: Sandbox, diagnostic: string) {
  if (!ticket.originConversation) return;
  let capability: Capability, detail: string;
  if (/SEC_E_NO_CREDENTIALS/.test(diagnostic) && /cargo|crates\.io|crate /i.test(diagnostic)) {
    capability = "cargo-registry"; detail = "Cargo 的 TLS 凭据不可用（SEC_E_NO_CREDENTIALS）";
  } else if (/ndk/i.test(diagnostic) && /clang/i.test(diagnostic) && /permission denied|access is denied|拒绝访问/i.test(diagnostic)) {
    capability = "ndk-clang"; detail = "当前沙箱拒绝执行 NDK clang";
  } else if (/kotlin|gradle/i.test(diagnostic) && /AccessDeniedException/i.test(diagnostic)) {
    capability = "cache"; detail = "Kotlin/Gradle 缓存访问被拒绝（AccessDeniedException）";
  } else return;
  record(storage, {capability, detail, runId, sandbox, profileId: ticket.profileId, conversationId: ticket.originConversation,
    workspaceRoot: canonicalPath(ticket.workspaceRoot), checkedAt: new Date().toISOString(), available: false, networkAccess: storedConfig(storage).codexNetworkAccess});
}

export function listCapabilityObservations(storage: SuperAgentDatabase, workspaceRoot?: string, conversationId?: string): Observation[] {
  const rows = storage.db.prepare(`SELECT value_json FROM kv_settings WHERE key GLOB 'capability:*'
    AND (? IS NULL OR json_extract(value_json,'$.workspaceRoot')=?)
    AND (? IS NULL OR json_extract(value_json,'$.conversationId')=?) ORDER BY updated_at DESC`)
    .all(workspaceRoot ? canonicalPath(workspaceRoot) : null, workspaceRoot ? canonicalPath(workspaceRoot) : null, conversationId ?? null, conversationId ?? null);
  return rows.map(row => JSON.parse(String(row.value_json)) as Observation);
}

export function assertWorkerCapabilities(storage: SuperAgentDatabase, workspaceRoot: string, profileId: string,
  required: readonly string[], conversationId?: string, sandbox: Sandbox = "workspace-write") {
  if (!required.length) return;
  const config = storedConfig(storage);
  const rows = listCapabilityObservations(storage, workspaceRoot, conversationId);
  for (const name of required) {
    const row = rows.find(r => r.profileId === profileId && r.capability === name && r.sandbox === sandbox
      && r.networkAccess === config.codexNetworkAccess && Date.now() - Date.parse(r.checkedAt) < 3_600_000);
    if (!row?.available) throw new Error(`${profileId} · ${name} · ${row?.detail ?? "请先在目标沙箱运行 superagent_probe_capabilities"}`);
  }
}

// A host administrator can register installed tool binaries in host-config.json.
// Shared SDK directories are readable through their existing filesystem permissions.
function resolveTool(storage: SuperAgentDatabase, name: Capability, workspace: string): string {
  const hostConfig = path.join(storage.dataDir, "host-config.json");
  const configured = fs.existsSync(hostConfig) ? JSON.parse(fs.readFileSync(hostConfig, "utf8")).toolchain?.[name] : null;
  if (configured && (typeof configured !== "string" || !path.isAbsolute(configured))) throw new Error("工具链登记必须使用绝对路径。");
  const binaryName = name === "ndk-clang" ? "clang" : name;
  const exe = process.platform === "win32" ? binaryName + (name === "kotlinc" ? ".bat" : ".exe") : binaryName;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.platform === "win32" && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Android", "Sdk") : undefined);
  const specifiedNdk = process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_ROOT;
  const ndkParent = sdk && path.join(sdk, "ndk");
  const ndks = specifiedNdk ? [specifiedNdk] : name === "ndk-clang" && ndkParent && fs.existsSync(ndkParent)
    ? fs.readdirSync(ndkParent, {withFileTypes:true}).filter(entry => entry.isDirectory())
        .map(entry => entry.name).sort((a,b) => b.localeCompare(a, "en", {numeric:true})).map(version => path.join(ndkParent,version))
    : [];
  const platform = process.platform === "win32" ? "windows-x86_64" : process.platform === "darwin" ? "darwin-x86_64" : "linux-x86_64";
  const candidates = configured ? [configured] : [
    ...(name === "node" ? [process.execPath] : []),
    ...(name === "java" && process.env.JAVA_HOME ? [path.join(process.env.JAVA_HOME, "bin", exe)] : []),
    ...(name === "adb" && sdk ? [path.join(sdk, "platform-tools", exe)] : []),
    ...(name === "ndk-clang" ? ndks.map(ndk => path.join(ndk, "toolchains", "llvm", "prebuilt", platform, "bin", exe))
      : (process.env.PATH || "").split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, exe))),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
    const real = fs.realpathSync(candidate);
    const rel = path.relative(workspace, real);
    if (rel && (rel.startsWith(".." + path.sep) || path.isAbsolute(rel))) return real;
  }
  throw new Error("未找到独立安装的工具，可在 host-config.json 的 toolchain 中登记绝对路径。");
}

export async function probeWorkerCapabilities(storage: SuperAgentDatabase, executable: string, profileId: string,
  workspace: string, conversationId: string, sandbox: Sandbox, names: readonly Capability[]) {
  const root = canonicalPath(workspace);
  const config = storedConfig(storage);
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(storage.dataDir), "probe-"));
  // Use a dedicated writable directory. Probes never need write access to the user's checkout.
  async function run(args: string[]) {
    const opts = { cwd: scratch, env: sandbox === "workspace-write" ? {...process.env, ...cacheEnvironment(scratch)} : process.env,
      timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true };
    return process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)
      ? execute(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", formatWindowsCmdCommand(executable, args)], { ...opts, windowsVerbatimArguments: true })
      : execute(executable, args, opts);
  }
  try {
    const result: Observation[] = [];
    for (const capability of new Set(names)) {
      let available = false;
      let detail: string;
      let program: string | undefined;
      try {
        if (capability === "search") {
          if (!config.codexNetworkAccess) throw new Error("当前工作区已关闭联网检索。");
          const help = await run(["--help"]);
          if (!help.stdout.includes("--search")) throw new Error("当前 Codex CLI 未提供原生联网检索。");
          detail = "原生检索可配置，实际来源以本轮报告为准。";
        } else {
          const cache = capability === "cache";
          if (cache && sandbox !== "workspace-write") throw new Error("只读轮次没有可写构建缓存。");
          if (capability === "cargo-registry" && (!config.codexNetworkAccess || sandbox === "read-only")) throw new Error("当前沙箱未启用构建依赖联网。");
          program = cache ? process.execPath : resolveTool(storage, capability === "cargo-registry" ? "cargo" : capability, root);
          if (cache) {
            fs.writeFileSync(path.join(scratch, "probe-cache.cjs"), [
              'const fs = require("node:fs");',
              'const path = require("node:path");',
              'for (const name of ["TEMP", "GRADLE_USER_HOME", "CARGO_TARGET_DIR"]) {',
              '  const dir = process.env[name];',
              '  fs.mkdirSync(dir, { recursive: true });',
              '  fs.writeFileSync(path.join(dir, "probe.tmp"), "ok", { flag: "wx" });',
              '}',
            ].join("\n"));
          }
          const command = cache ? [program, "probe-cache.cjs"] :
            capability === "cargo-registry" ? [program, "search", "--limit", "1", "--registry", "crates-io", "serde"] :
            [program, capability === "java" || capability === "kotlinc" ? "-version" : capability === "adb" ? "version" : "--version"];
          const invocation = process.platform === "win32" && /\.(cmd|bat)$/i.test(program)
            ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", formatWindowsCmdCommand(program, command.slice(1))] : command;
          const { stdout, stderr } = await run(["sandbox", "-c", `sandbox_mode="${sandbox}"`, "-c",
            `sandbox_workspace_write.network_access=${config.codexNetworkAccess}`, "--", ...invocation]);
          detail = cache ? "已在隔离可写目录创建探测文件" : (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.slice(0, 240) || "沙箱执行成功";
        }
        available = true;
      } catch (error) {
        const cause = error as Error & { stderr?: string };
        detail = (cause.stderr?.trim() || cause.message).slice(-480);
      }
      const observation = { capability, workspaceRoot: root, profileId, conversationId, sandbox, available, detail, program,
        networkAccess: config.codexNetworkAccess, checkedAt: new Date().toISOString() };
      record(storage, observation);
      result.push(observation);
    }
    return result;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

export function runtimeCapabilityNotes(storage: SuperAgentDatabase, workspace: string, conversation: string | null,
  profile: string, sandbox: Sandbox) {
  if (!conversation) return "";
  const rows = listCapabilityObservations(storage, workspace, conversation)
    .filter(r => r.profileId === profile && r.sandbox === sandbox && Date.now() - Date.parse(r.checkedAt) < 3_600_000);
  if (!rows.length) return "";
  return "\n本执行环境的能力探测记录\n" + rows.map(r =>
    `${r.capability} · ${r.available ? "可用" : "受阻"} · ${r.program ?? ""} ${r.detail}`).join("\n");
}
