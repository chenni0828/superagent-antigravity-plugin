import { withdrawNotifications } from "../notification/outbox.js";
import fs from "node:fs";
import path from "node:path";
import type { RoutingDefaults } from "../workflow/types.js";
import { CODEX_SPEEDS, GEMINI_MODEL_TIERS, WORKER_ENGINES } from "../shared/types.js";
import type {
  GeminiWorkspaceMode,
  ModelCapability,
  SuperAgentConfig,
  WorkerEngine,
  WorkerProfile,
} from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import {
  ALL_REASONING_EFFORTS,
  DEFAULT_CONFIG,
  legacyGuidelines,
  DEFAULT_PROFILES,
  validateReasoningEffortForModel,
} from "./defaults.js";

const KEY_CONFIG = "superagent_config";
const KEY_PROFILES = "worker_profiles";
const KEY_HARNESS_DEFAULTS = "harness_defaults_v2";
const KEY_LAST_AUTO_EXECUTABLE = "codex_catalog_last_auto_executable";
interface CachedModelCatalog {
  models: ModelCapability[];
  updatedAt: string;
}

function catalogKey(executablePath: string): string {
  const absolute = path.resolve(executablePath);
  return "codex_catalog_by_executable:" + (process.platform === "win32" ? absolute.toLowerCase() : absolute);
}

const SHELL_META_PATTERN = /[&|;<>^\r\n]/;

export function validateControlledExecutablePath(
  candidatePath: string,
  allowedVerifiedPaths?: string[]
): { valid: boolean; normalized: string; reason?: string } {
  const trimmed = candidatePath.trim();
  if (!trimmed) {
    return { valid: true, normalized: "" };
  }
  if (SHELL_META_PATTERN.test(trimmed)) {
    return { valid: false, normalized: "", reason: "路径包含非法 shell 元字符" };
  }
  const resolved = path.resolve(trimmed);
  const base = path.basename(resolved).toLowerCase();
  const isRecognizedBinary =
    base === "codex.exe" || base === "codex.cmd" || base === "codex";

  if (allowedVerifiedPaths !== undefined) {
    const allowedSet = new Set(
      allowedVerifiedPaths.map((p) => path.resolve(p).toLowerCase())
    );
    if (!allowedSet.has(resolved.toLowerCase())) {
      return {
        valid: false,
        normalized: "",
        reason:
          allowedVerifiedPaths.length === 0
            ? "当前未探测到任何可用的本机 Codex 候选路径，拒绝设置任意可执行路径；请先安装 Codex CLI 或编辑受控 host-config.json"
            : "该路径不在本机探测通过的 Codex 可执行白名单中；请先写入 host-config.json 或选择已探测候选路径",
      };
    }
  } else if (!isRecognizedBinary) {
    return {
      valid: false,
      normalized: "",
      reason: "仅允许指向名为 codex.exe / codex.cmd / codex 的可执行文件",
    };
  }

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return {
      valid: false,
      normalized: "",
      reason: `指定路径不存在或不是文件: ${resolved}`,
    };
  }

  return { valid: true, normalized: resolved };
}

export function storedConfig(storage: SuperAgentDatabase): SuperAgentConfig {
  const row = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key = ?").get(KEY_CONFIG);
  return { ...DEFAULT_CONFIG, ...(row && JSON.parse(String(row.value_json))), orchestratorReadOnly: true };
}

function normalizeProfile(profile: WorkerProfile & { modelTier?: unknown }): WorkerProfile {
  // Older partial saves could omit fields. Keep the user's explicit choices.
  const defaults = DEFAULT_PROFILES.find((item) => item.id === profile.id);
  const { strictAntiDefensive, modelTier: _oldTier, ...current } = profile;
  const merged = { ...defaults, ...current };
  const engine = WORKER_ENGINES.includes(merged.engine) ? merged.engine : "codex_cli";
  const base: WorkerProfile = {
    ...merged,
    engine,
    model: merged.model ?? "",
    reasoningEffort:
      engine === "codex_cli"
        ? (ALL_REASONING_EFFORTS.find((effort) => effort === merged.reasoningEffort) ?? null)
        : null,
    codingGuidelines: profile.codingGuidelines ?? legacyGuidelines(strictAntiDefensive ?? engine === "codex_cli"),
    routingHint: merged.routingHint,
    enabled: Boolean(merged.enabled),
    allowSubagents: false, requireReview: true,
  };
  if (engine === "gemini_subagent") {
    base.workspaceMode = merged.writable || merged.workspaceMode === "branch" ? "branch" : "share";
    base.model = base.model.trim();
  }
  return base;
}

export function storedProfiles(storage: SuperAgentDatabase): WorkerProfile[] {
  const row = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(KEY_PROFILES);
  return row ? (JSON.parse(String(row.value_json)) as WorkerProfile[]).map(normalizeProfile) : DEFAULT_PROFILES;
}

function withLegacyFlag(profile: WorkerProfile): WorkerProfile {
  return { ...profile, strictAntiDefensive: Boolean(profile.codingGuidelines) };
}

export class RegistryStore {
  private readonly hostConfigPath: string;
  private autoDetectedExecutable: string | null = null;

  constructor(private readonly storage: SuperAgentDatabase) {
    this.hostConfigPath = path.join(storage.dataDir, "host-config.json");
    this.ensureInitialized();
  }

  private ensureInitialized(): void {
    const now = new Date().toISOString();
    this.storage.withTransaction(() => {
      const existingConfig = this.readKv<SuperAgentConfig>(KEY_CONFIG);
      if (!existingConfig) {
        this.writeKv(KEY_CONFIG, DEFAULT_CONFIG, now);
      }
      const existingProfiles = this.readKv<WorkerProfile[]>(KEY_PROFILES);
      if (!existingProfiles) {
        this.writeKv(KEY_PROFILES, DEFAULT_PROFILES, now);
      } else {
        const migrated = existingProfiles.map(normalizeProfile);
        if (!this.readKv<boolean>(KEY_HARNESS_DEFAULTS)) {
          for (const profile of DEFAULT_PROFILES.filter(item => item.id === "dsh-research" || item.id === "gemini-frontend")) {
            if (!migrated.some(item => item.id === profile.id)) migrated.push(profile);
          }
        }
        if (JSON.stringify(existingProfiles) !== JSON.stringify(migrated)) this.writeKv(KEY_PROFILES, migrated, now);
      }
      if (!this.readKv<boolean>(KEY_HARNESS_DEFAULTS)) this.writeKv(KEY_HARNESS_DEFAULTS, true, now);
    });
  }

  private readKv<T>(key: string): T | null {
    const row = this.storage.db
      .prepare("SELECT value_json FROM kv_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  private writeKv(key: string, value: unknown, updatedAt: string): void {
    this.storage.db
      .prepare(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), updatedAt);
  }

  public getHostConfigFilePath(): string {
    return this.hostConfigPath;
  }

  public getHostCodexExecutable(): string {
    return this.readHostExecutable("codexExecutable");
  }

  public getHostDshExecutable(): string {
    return this.readHostExecutable("dshExecutable");
  }

  private readHostExecutable(key: "codexExecutable" | "dshExecutable"): string {
    try {
      const raw = fs.readFileSync(this.hostConfigPath, "utf-8");
      const value = JSON.parse(raw)?.[key];
      return typeof value === "string" ? value.trim() : "";
    } catch {
      return "";
    }
  }

  public getConfig(): SuperAgentConfig {
    const merged = storedConfig(this.storage);
    const hostExecutable = this.getHostCodexExecutable();
    if (hostExecutable) merged.codexExecutable = hostExecutable;
    return merged;
  }

  public updateConfig(
    patch: Partial<Omit<SuperAgentConfig, "codexExecutable">> & {
      codexExecutable?: string;
    },
    options?: {
      allowExecutableUpdate?: boolean;
      allowedVerifiedPaths?: string[];
    }
  ): SuperAgentConfig {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const current = this.readKv<SuperAgentConfig>(KEY_CONFIG) ?? DEFAULT_CONFIG;
      const next: SuperAgentConfig = { ...DEFAULT_CONFIG, ...current };

      if (patch.codexSandbox !== undefined) {
        if (
          patch.codexSandbox !== "workspace-write" &&
          patch.codexSandbox !== "read-only"
        ) {
          throw new Error(`不支持的 codexSandbox 值: ${String(patch.codexSandbox)}`);
        }
        next.codexSandbox = patch.codexSandbox;
      }

      if (patch.codexNetworkAccess !== undefined) {
        next.codexNetworkAccess = patch.codexNetworkAccess;
      }

      if (patch.codexSpeed !== undefined) {
        if (!CODEX_SPEEDS.includes(patch.codexSpeed)) {
          throw new Error(`不支持的 Codex 速度档位 ${patch.codexSpeed}`);
        }
        next.codexSpeed = patch.codexSpeed;
      }

      if (patch.maxNormalConcurrency !== undefined) {
        next.maxNormalConcurrency = Math.max(
          1,
          Math.min(10, Math.floor(patch.maxNormalConcurrency))
        );
      }

      if (patch.maxFollowupConcurrency !== undefined) {
        next.maxFollowupConcurrency = Math.max(
          0,
          Math.min(5, Math.floor(patch.maxFollowupConcurrency))
        );
      }

      if (patch.defaultWorkspaceRoot !== undefined) {
        next.defaultWorkspaceRoot = patch.defaultWorkspaceRoot.trim();
      }

      next.orchestratorReadOnly = true;

      if (patch.autoRelayOnComplete !== undefined) {
        next.autoRelayOnComplete = patch.autoRelayOnComplete;
        if (!next.autoRelayOnComplete) withdrawNotifications(this.storage);
      }

      if (patch.codexExecutable !== undefined) {
        if (!options?.allowExecutableUpdate) {
          throw new Error(
            "安全限制：不允许直接通过模型侧工具修改 codexExecutable；请从本机探测白名单切换或编辑受控 host-config.json"
          );
        }
        if (this.getHostCodexExecutable()) {
          throw new Error(`Codex 可执行路径由 ${this.hostConfigPath} 指定，请在该文件中修改或清空 codexExecutable。`);
        }
        const check = validateControlledExecutablePath(
          patch.codexExecutable,
          options.allowedVerifiedPaths
        );
        if (!check.valid) {
          throw new Error(check.reason ?? "无效的 codexExecutable 路径");
        }
        next.codexExecutable = check.normalized;
      }

      this.writeKv(KEY_CONFIG, next, now);
      return this.getConfig();
    });
  }

  public setAutoDetectedExecutable(executablePath: string | null): void {
    this.autoDetectedExecutable = executablePath;
  }

  public getHostModels(): string[] {
    return this.readKv<string[]>("host_subagent_models") ?? [];
  }

  public setHostModels(models: string[]): void {
    this.writeKv("host_subagent_models", [...new Set(models)], new Date().toISOString());
  }

  private supportsHostModel(model: string): boolean {
    const models = this.getHostModels();
    return model === "inherit" || (models.length ? models.includes(model) : GEMINI_MODEL_TIERS.some(tier => tier === model));
  }

  public getRoutingDefaults(): RoutingDefaults {
    return { frontend:"gemini-frontend", backend:"codex-core", search:"dsh-research",
      reviewCodex:"gemini-review", reviewGemini:"codex-core", ...this.readKv<Partial<RoutingDefaults>>("routing_defaults") };
  }

  public updateRoutingDefaults(patch: Partial<RoutingDefaults>): RoutingDefaults {
    return this.storage.withTransaction(() => {
      for (const [role, id] of Object.entries(patch)) {
        const profile = this.getProfile(id);
        if (!profile) throw new Error(`执行者配置不存在：${id}`);
        if ((role === "frontend" || role === "backend") &&
            profile.engine !== "codex_cli" && !profile.writable) throw new Error(`执行者配置无实施权限：${id}`);
        if (role.startsWith("review") && profile.engine === "dsh_cli") throw new Error("独立代码审查需要 Codex 或宿主子代理");
      }
      const next = { ...this.getRoutingDefaults(), ...patch };
      this.writeKv("routing_defaults", next, new Date().toISOString());
      return next;
    });
  }

  public getCachedModelCatalog(): CachedModelCatalog | null {
    const executable = this.getConfig().codexExecutable || this.autoDetectedExecutable ||
      this.readKv<string>(KEY_LAST_AUTO_EXECUTABLE);
    return executable ? this.readKv<CachedModelCatalog>(catalogKey(executable)) : null;
  }

  public getModelCatalog(): ModelCapability[] {
    return this.getCachedModelCatalog()?.models ?? [];
  }

  public saveModelCatalog(executable: string, models: ModelCapability[], updatedAt: string): void {
    this.storage.withTransaction(() => {
      const key = catalogKey(executable);
      const previous = this.readKv<CachedModelCatalog>(key);
      if (!previous || previous.updatedAt <= updatedAt) {
        this.writeKv(key, { models, updatedAt }, updatedAt);
      }
      if (!this.getConfig().codexExecutable && this.autoDetectedExecutable === executable) {
        this.writeKv(KEY_LAST_AUTO_EXECUTABLE, executable, updatedAt);
      }
    });
  }

  public listProfiles(): WorkerProfile[] {
    return storedProfiles(this.storage).map(withLegacyFlag);
  }

  public listEnabledProfiles(): WorkerProfile[] {
    return this.listProfiles().filter((p) => p.enabled);
  }

  public getProfile(profileId: string): WorkerProfile | undefined {
    return this.listProfiles().find((p) => p.id === profileId);
  }

  public createProfile(input: {
    id: string;
    name: string;
    engine: WorkerEngine;
    enabled?: boolean;
    model?: string;
    reasoningEffort?: WorkerProfile["reasoningEffort"];
    allowSubagents?: boolean;
    requireReview?: boolean;
    strictAntiDefensive?: boolean;
    routingHint?: string;
    codingGuidelines?: string;
    workspaceMode?: GeminiWorkspaceMode;
    writable?: boolean;
  }): WorkerProfile {
    const id = input.id.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-_]{1,31}$/.test(id)) {
      throw new Error(
        "执行者 ID 仅支持 2-32 位小写字母、数字、短横线或下划线，且需以字母或数字开头。"
      );
    }
    const name = input.name.trim();
    if (!name) {
      throw new Error("执行者名称不能为空。");
    }
    if (!WORKER_ENGINES.includes(input.engine)) {
      throw new Error(`不支持的执行者引擎: ${String(input.engine)}`);
    }
    const model = (input.model ?? "").trim();
    if (input.engine === "gemini_subagent" && model && !this.supportsHostModel(model))
      throw new Error("请选择宿主支持的模型档位。");

    const profile: WorkerProfile = {
      id,
      name,
      engine: input.engine,
      enabled: input.enabled ?? true,
      model,
      reasoningEffort: input.engine === "codex_cli" ? (input.reasoningEffort ?? null) : null,
      allowSubagents: false,
      requireReview: true,
      codingGuidelines: input.codingGuidelines ?? legacyGuidelines(input.strictAntiDefensive ?? input.engine === "codex_cli"),
      routingHint: (input.routingHint ?? "").trim(),
      ...(input.engine === "gemini_subagent"
        ? {
            writable: Boolean(input.writable),
            workspaceMode: input.writable ? "branch" : input.workspaceMode ?? "share",
          }
        : {}),
    };

    const catalog = this.getModelCatalog();
    if (profile.engine === "codex_cli") {
      const check = validateReasoningEffortForModel(
        profile.model,
        profile.reasoningEffort,
        catalog
      );
      if (!check.valid) {
        throw new Error(check.message);
      }
    }

    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const profiles = storedProfiles(this.storage);
      if (profiles.some((p) => p.id === id)) {
        throw new Error(`执行者 ID "${id}" 已存在。`);
      }
      profiles.push(profile);
      this.writeKv(KEY_PROFILES, profiles, now);
      return withLegacyFlag(profile);
    });
  }

  public deleteProfile(profileId: string): { deletedId: string; remaining: WorkerProfile[] } {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const profiles = storedProfiles(this.storage);
      const idx = profiles.findIndex((p) => p.id === profileId);
      if (idx < 0) {
        throw new Error(`未找到执行者配置: ${profileId}`);
      }
      if (profiles.length <= 1) {
        throw new Error("至少保留一个执行者配置，无法删除。");
      }
      const remaining = profiles.filter((p) => p.id !== profileId);
      this.writeKv(KEY_PROFILES, remaining, now);
      return { deletedId: profileId, remaining };
    });
  }

  public updateProfile(
    profileId: string,
    patch: Partial<Omit<WorkerProfile, "id" | "engine">>
  ): WorkerProfile {
    const catalog = this.getModelCatalog();
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const profiles = storedProfiles(this.storage);
      const idx = profiles.findIndex((p) => p.id === profileId);
      if (idx < 0) {
        throw new Error(`未找到执行者配置: ${profileId}`);
      }
      const existing = profiles[idx]!;
      const definedPatch = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      ) as Partial<Omit<WorkerProfile, "id" | "engine">>;
      if (typeof definedPatch.name === "string") {
        const trimmedName = definedPatch.name.trim();
        if (!trimmedName) {
          throw new Error("执行者名称不能为空。");
        }
        definedPatch.name = trimmedName;
      }
      if (definedPatch.strictAntiDefensive !== undefined) {
        definedPatch.codingGuidelines ??= legacyGuidelines(definedPatch.strictAntiDefensive);
        delete definedPatch.strictAntiDefensive;
      }
      const updated: WorkerProfile = {
        ...existing,
        ...definedPatch,
        allowSubagents: false,
        requireReview: true,
        id: existing.id,
        engine: existing.engine,
      };
      updated.model = updated.model.trim();
      if (updated.engine === "codex_cli") {
        const check = validateReasoningEffortForModel(
          updated.model,
          updated.reasoningEffort,
          catalog,
          existing
        );
        if (!check.valid) {
          throw new Error(check.message);
        }
      } else if (updated.engine === "gemini_subagent") {
        if (updated.model && updated.model !== existing.model && !this.supportsHostModel(updated.model))
          throw new Error("请选择宿主支持的模型档位。");
        updated.reasoningEffort = null;
        updated.workspaceMode = updated.writable ? "branch" : updated.workspaceMode ?? "share";
      } else {
        updated.reasoningEffort = null;
        delete updated.writable;
        delete updated.workspaceMode;
      }
      profiles[idx] = updated;
      this.writeKv(KEY_PROFILES, profiles, now);
      return withLegacyFlag(updated);
    });
  }
}
