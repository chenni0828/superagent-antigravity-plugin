import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodexCandidate, CodexProbeResult } from "../shared/types.js";
import {
  detectExecutableKind,
  formatWindowsCmdCommand,
  type SubagentFeature,
} from "./command-builder.js";

function runBinaryQuick(
  executablePath: string,
  kind: "exe" | "cmd" | "other",
  args: string[],
  timeoutMs = 5000
): { ok: boolean; stdout: string; stderr: string } {
  const res =
    process.platform === "win32" && kind === "cmd"
      ? spawnSync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", formatWindowsCmdCommand(executablePath, args)],
          {
            encoding: "utf-8",
            timeout: timeoutMs,
            windowsHide: true,
            windowsVerbatimArguments: true,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          }
        )
      : spawnSync(executablePath, args, {
          encoding: "utf-8",
          timeout: timeoutMs,
          windowsHide: true,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });

  if (res.error || res.status !== 0) {
    return {
      ok: false,
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr || res.error?.message || `退出码 ${res.status}`),
    };
  }
  return {
    ok: true,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

const subagentFeatures = new Map<string, { version: string; feature: SubagentFeature }>();

export function probeSubagentFeature(executablePath: string, lastKnownVersion: string | null): SubagentFeature {
  const kind = detectExecutableKind(executablePath);
  const run = (args: string[]) => runBinaryQuick(executablePath, kind, args);
  // A configured binary (including the target behind an npm shim) may be upgraded in place.
  const versionResult = run(["--version"]);
  const version = versionResult.stdout.trim();
  const failure = (reason: string) => new Error(
    `无法确认 ${version || lastKnownVersion || "未知版本 Codex CLI"} 的子代理禁用方式（${executablePath}）：${reason}`
  );
  if (!versionResult.ok || !version) throw failure(versionResult.stderr.trim() || "无法读取版本");
  const key = process.platform === "win32" ? executablePath.toLowerCase() : executablePath;
  const cached = subagentFeatures.get(key);
  if (cached?.version === version) return cached.feature;

  function featureRows(overrides: string[]) {
    const list = run([...overrides, "features", "list"]);
    if (!list.ok) throw failure(`features list 失败：${list.stderr.trim()}`);
    return list.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/));
  }
  const rows = featureRows([]);
  const names = ["multi_agent_v2", "multi_agent", "collab"] as const;
  const feature = names.find(name => rows.some(([id]) => id === name));
  if (!feature) throw failure("features list 未列出可用的子代理开关");
  if (rows.some(([id, stage]) => id === feature && stage === "removed")) {
    throw failure(`CLI 已移除 ${feature} 开关`);
  }
  const disabled = featureRows(["--disable", feature]).find(([id]) => id === feature);
  if (disabled?.at(-1) !== "false") {
    throw failure(`--disable ${feature} 未生效`);
  }
  subagentFeatures.set(key, { version, feature });
  return feature;
}

function parseSemverTuple(versionStr: string | null): [number, number, number, number] {
  if (!versionStr) {
    return [0, 0, 0, 0];
  }
  const m = /(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z]+\.(\d+))?/.exec(versionStr);
  if (!m) {
    return [0, 0, 0, 0];
  }
  return [
    Number(m[1] ?? 0),
    Number(m[2] ?? 0),
    Number(m[3] ?? 0),
    Number(m[4] ?? 999999),
  ];
}

function compareSemverDesc(a: string | null, b: string | null): number {
  const va = parseSemverTuple(a);
  const vb = parseSemverTuple(b);
  for (let i = 0; i < va.length; i += 1) {
    if (va[i]! !== vb[i]!) {
      return vb[i]! - va[i]!;
    }
  }
  return 0;
}

function discoverPathCandidates(): string[] {
  const found: string[] = [];
  const rawPath = process.env.PATH || process.env.Path || "";
  if (!rawPath) {
    return found;
  }
  const cwdLower = path.resolve(process.cwd()).toLowerCase();
  const internalDirs = [".sandbox-bin", path.join("plugins", ".plugin-appserver")]
    .map(dir => path.join(os.homedir(), ".codex", dir).toLowerCase());
  const names =
    process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];

  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || dir === "." || dir === "./" || dir === ".\\") {
      continue;
    }
    const resolvedDir = path.resolve(dir);
    // Never auto-discover untrusted binaries from the current working directory.
    if (
      process.platform === "win32"
        ? resolvedDir.toLowerCase() === cwdLower || internalDirs.includes(resolvedDir.toLowerCase())
        : resolvedDir === path.resolve(process.cwd())
    ) {
      continue;
    }
    for (const name of names) {
      const fullPath = path.join(resolvedDir, name);
      try {
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          found.push(fullPath);
        }
      } catch {
        // Ignore inaccessible PATH entry.
      }
    }
  }
  return found;
}

// Synchronous callers can use the last AppX result while discovery runs off the main thread.
let appxPaths: string[] = [];
let appxScan: Promise<void> | undefined;
let appxChecked = false;

async function discoverWindowsAppxCodex(): Promise<void> {
  const found: string[] = [];
  try {
    const { stdout } = await promisify(execFile)(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue).InstallLocation",
      ],
      {
        encoding: "utf-8",
        timeout: 4000,
        windowsHide: true,
      }
    );
    for (const line of stdout.split(/\r?\n/)) {
      const loc = line.trim();
      if (!loc) {
        continue;
      }
      const resExe = path.join(loc, "app", "resources", "codex.exe");
      if (fs.existsSync(resExe) && fs.statSync(resExe).isFile()) {
        found.push(resExe);
      }
    }
    if (found.length !== appxPaths.length || found.some((p, i) => p !== appxPaths[i])) {
      appxPaths = found;
    }
  } catch {
    // Keep the last known paths if package discovery is temporarily unavailable.
  }
}

export function refreshAppxPaths(force = false): Promise<void> | undefined {
  if (process.platform !== "win32" || (appxChecked && !force)) return appxScan;
  return appxScan ??= discoverWindowsAppxCodex().finally(() => {
    appxChecked = true;
    appxScan = undefined;
  });
}

export function getAppxPaths(): readonly string[] {
  return appxPaths;
}

function discoverKnownDirCandidates(): string[] {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData =
    process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  const potential = [
    ...appxPaths,
    path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
    path.join(appData, "npm", "codex.exe"),
    path.join(appData, "npm", "codex.cmd"),
    path.join(localAppData, "npm", "codex.exe"),
    path.join(localAppData, "npm", "codex.cmd"),
    path.join(home, ".cargo", "bin", "codex.exe"),
    path.join(home, ".local", "bin", "codex.exe"),
  ];

  return potential.filter((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

function inspectCandidate(
  candidatePath: string,
  source: CodexCandidate["source"]
): CodexCandidate {
  const resolved = path.resolve(candidatePath);
  const kind = detectExecutableKind(resolved);
  const verRes = runBinaryQuick(resolved, kind, ["--version"], 5000);
  const version = verRes.ok
    ? verRes.stdout.trim().split(/\r?\n/)[0]?.trim() || null
    : null;

  return {
    path: resolved,
    source,
    kind,
    version,
  };
}

export function collectCodexCandidates(
  configuredExecutable?: string,
  options?: { scanAllCandidates?: boolean }
): CodexCandidate[] {
  const seen = new Set<string>();
  const rawEntries: Array<{ path: string; source: CodexCandidate["source"] }> = [];

  const pushUnique = (p: string, source: CodexCandidate["source"]) => {
    const trimmed = p.trim();
    if (!trimmed) {
      return;
    }
    const resolved = path.resolve(trimmed);
    const key = resolved.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return;
    }
    seen.add(key);
    rawEntries.push({ path: resolved, source });
  };

  const hasConfigured = Boolean(configuredExecutable && configuredExecutable.trim());
  // When a trusted executable is already configured, avoid probing unrelated candidates
  // unless the caller explicitly requests a full candidate scan (e.g. console probe).
  if (!hasConfigured || options?.scanAllCandidates) {
    for (const p of discoverPathCandidates()) {
      pushUnique(p, "path");
    }
    for (const p of discoverKnownDirCandidates()) {
      pushUnique(p, "known_dir");
    }
  }

  if (hasConfigured) pushUnique(configuredExecutable!, "config");
  return rawEntries
    .map((entry) => inspectCandidate(entry.path, entry.source))
    .filter((c) => c.version !== null);
}

export function selectCodexProbe(scanned: CodexCandidate[], configuredExecutable?: string): CodexProbeResult {
  const configured = configuredExecutable?.trim();
  const configuredPath = configured ? path.resolve(configured) : null;
  const matches = (candidate: CodexCandidate) => process.platform === "win32"
    ? candidate.path.toLowerCase() === configuredPath?.toLowerCase()
    : candidate.path === configuredPath;
  const candidates = scanned
    .filter(candidate => candidate.source !== "config" || matches(candidate))
    .map(candidate => matches(candidate) ? { ...candidate, source: "config" as const } : candidate);
  candidates.sort((a, b) => {
    if (a.source === "config" && b.source !== "config") return -1;
    if (b.source === "config" && a.source !== "config") return 1;
    const verCmp = compareSemverDesc(a.version, b.version);
    if (verCmp !== 0) return verCmp;
    if (a.kind === "exe" && b.kind !== "exe") return -1;
    if (b.kind === "exe" && a.kind !== "exe") return 1;
    return a.path.localeCompare(b.path);
  });

  const best = configured ? candidates.find(matches) : candidates[0];
  return {
    ready: Boolean(best),
    selectedPath: best?.path ?? null,
    selectedKind: best?.kind ?? null,
    version: best?.version ?? null,
    candidates,
    error: best ? null : configured
      ? `已配置的 codexExecutable 不可用或无法执行: ${configured}`
      : "未在本机 PATH 或常见安装目录检测到可用的 Codex CLI。请安装 Codex CLI（如 npm i -g @openai/codex）或在受控 host-config.json 中配置 codexExecutable。",
    checkedAt: new Date().toISOString(),
  };
}

export function probeCodexCli(
  configuredExecutable?: string,
  options?: { scanAllCandidates?: boolean }
): CodexProbeResult {
  if (!configuredExecutable?.trim() || options?.scanAllCandidates) {
    void refreshAppxPaths(options?.scanAllCandidates);
  }
  return selectCodexProbe(collectCodexCandidates(configuredExecutable, options), configuredExecutable);
}
