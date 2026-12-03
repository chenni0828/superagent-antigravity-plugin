export const WORKER_ENGINES = ["codex_cli", "gemini_subagent", "dsh_cli"] as const;
export type WorkerEngine = (typeof WORKER_ENGINES)[number];
export const GEMINI_MODEL_TIERS = ["inherit", "pro", "flash", "flash_lite"] as const;
export type BaselineMode = "head" | "working_tree" | "ref";

export type GeminiWorkspaceMode = "share" | "branch";
export type GeminiSubagentState = "none" | "running" | "idle" | "killed";

export const CODEX_SPEEDS = ["inherit", "standard", "fast"] as const;
export type CodexSpeed = (typeof CODEX_SPEEDS)[number];

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export type TicketStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "blocked"
  | "out_of_scope"
  | "review_required"
  | "ready"
  | "archived"
  | "stopped"
  | "failed";

export type RunStatus = "running" | "completed" | "failed" | "stopped";

export type SlotType = "normal" | "human_followup";

export type WorkerOutcome =
  | "ready"
  | "needs_input"
  | "blocked"
  | "out_of_scope";

export interface WorkerStructuredOutput {
  outcome: WorkerOutcome;
  summary: string;
  question: string | null;
  verification_summary: string | null;
  changed_files: string[];
}

export interface ModelCapability {
  id: string;
  label: string;
  serviceTiers?: Array<{ id: string; name: string; description: string }>;
  supportedEfforts: ReasoningEffort[];
  effortDescriptions?: Partial<Record<ReasoningEffort, string>>;
  defaultEffort: ReasoningEffort | null;
  isDefault?: boolean;
}

export interface ModelCatalogStatus {
  source: "live" | "cached" | "unavailable";
  updatedAt: string | null;
  error: string | null;
}

export interface WorkerProfile {
  id: string;
  name: string;
  engine: WorkerEngine;
  enabled: boolean;
  model: string;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean;
  requireReview: boolean;
  codingGuidelines: string;
  strictAntiDefensive?: boolean;
  routingHint: string;
  workspaceMode?: GeminiWorkspaceMode;
  writable?: boolean;
}

export interface SuperAgentConfig {
  autoRelayOnComplete: boolean;
  codexExecutable: string;
  codexSpeed: CodexSpeed;
  codexSandbox: "workspace-write" | "read-only";
  codexNetworkAccess: boolean;
  maxNormalConcurrency: number;
  maxFollowupConcurrency: number;
  defaultWorkspaceRoot: string;
  orchestratorReadOnly: boolean;
}

export interface CodexCandidate {
  path: string;
  source: "config" | "path" | "known_dir";
  kind: "exe" | "cmd" | "other";
  version: string | null;
}

export interface CodexProbeResult {
  ready: boolean;
  selectedPath: string | null;
  selectedKind: "exe" | "cmd" | "other" | null;
  version: string | null;
  candidates: CodexCandidate[];
  error: string | null;
  checkedAt: string;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface DelegationEvent {
  timestamp: string;
  toolOrType: string;
  summary: string;
}

export interface TicketRecord {
  deliverableKind: "report" | "changes";
  sourceTicketId: string | null;
  dispatchId: string | null;
  activeDispatchId: string | null;
  originConversation: string | null;
  executionConfirmed: boolean;
  reportUri: string | null;
  id: string;
  title: string;
  mandate: string;
  profileId: string;
  engine: WorkerEngine;
  status: TicketStatus;
  workspaceRoot: string;
  baseCommitSha: string;
  baselineMode: BaselineMode;
  baselineRef: string | null;
  originHeadSha: string | null;
  dirtyFileCountAtCreation: number | null;
  appliedCommitSha: string | null;
  mergeBaseSha: string | null;
  mergeResultSha: string | null;
  cleanupError: string | null;
  worktreePath: string | null;
  branchName: string | null;
  sandboxMode: "workspace-write" | "read-only" | null;
  codexThreadId: string | null;
  codexThreadSpeed: CodexSpeed;
  geminiSubagentId: string | null;
  geminiSubagentState: GeminiSubagentState;
  geminiWorkspaceMode: GeminiWorkspaceMode | null;
  activeRunId: string | null;
  modelUsed: string | null;
  reasoningEffortUsed: ReasoningEffort | null;
  allowSubagents: boolean;
  requireReview: boolean;
  codingGuidelines: string | null;
  strictAntiDefensive?: boolean;
  latestSummary: string | null;
  pendingQuestion: string | null;
  lastError: string | null;
  approvedSnapshotHash: string | null;
  reviewNote: string | null;
  deliveredCommitSha: string | null;
  deliveredSnapshotHash: string | null;
  deliveryIsCurrent?: boolean;
  deliveredBranch: string | null;
  worktreeCleaned: boolean;
  delegations: DelegationEvent[];
  tokenUsage: TokenUsage;
  createdAt: string;
  updatedAt: string;
}

export const HISTORY_PAGE_SIZE = 20;

export type BoardTicket = Pick<TicketRecord, "id" | "title" | "status" | "engine" | "profileId" | "deliverableKind" |
  "deliveryIsCurrent" | "deliveredCommitSha" | "reportUri" | "executionConfirmed" | "modelUsed" |
  "reasoningEffortUsed" | "allowSubagents" | "worktreeCleaned" | "worktreePath"> & {
  runId?: string | null;
  latestSummary?: string | null;
};

export function hasCurrentDelivery(ticket: Pick<TicketRecord, "deliveryIsCurrent" | "deliveredCommitSha">): boolean {
  // Older servers expose the saved SHA without deliveryIsCurrent.
  return ticket.deliveryIsCurrent ?? Boolean(ticket.deliveredCommitSha);
}

export interface TicketRunRecord {
  waitStrategy: "sidecar" | "waiter" | "host";
  dispatchId: string | null;
  runId: string;
  ticketId: string;
  engine: WorkerEngine;
  projectRoot: string;
  worktreePath: string | null;
  branchName: string | null;
  baseCommitSha: string;
  sandboxMode: "workspace-write" | "read-only" | null;
  slotType: SlotType;
  status: RunStatus;
  ownerPid: number;
  workerPid: number | null;
  threadId: string | null;
  subagentConversationId: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean;
  prompt: string;
  outcome: WorkerOutcome | null;
  summary: string | null;
  verificationSummary: string | null;
  question: string | null;
  errorMessage: string | null;
  logFilePath: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface FollowupRecord {
  waitStrategy: "sidecar" | "waiter" | "host";
  id: number;
  ticketId: string;
  prompt: string;
  source: "human" | "review_rework";
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean | null;
  model: string | null;
  status: "queued" | "claimed" | "delivered" | "failed_delivery" | "cancelled";
  runId: string | null;
  deliveryError: string | null;
  updatedAt: string;
  createdAt: string;
}

export type CompletionStatus = Extract<TicketStatus, "review_required" | WorkerOutcome | "failed" | "stopped">;

export interface CompletionNotification {
  id: number;
  message: string;
  conversationId: string | null;
  leaseUntil: string;
}

export interface TicketEventRecord {
  id: number;
  ticketId: string;
  runId: string | null;
  level: "info" | "warn" | "error";
  kind: string;
  message: string;
  createdAt: string;
}

export interface FileChangeEntry {
  snapshotError?: string;
  path: string;
  absolutePath: string;
  fileUri: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked" | "committed";
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  committedSinceBase: boolean;
  sizeBytes: number;
}

export interface TicketChangesSnapshot {
  ticketId: string;
  worktreePath: string;
  baseCommitSha: string;
  headCommitSha: string;
  snapshotHash: string;
  totalFiles: number;
  files: FileChangeEntry[];
  statSummary: string;
}

export interface FileDiffPage {
  ticketId: string;
  filePath: string;
  snapshotHash: string;
  status: FileChangeEntry["status"];
  offsetLines: number;
  offsetChars: number;
  nextOffsetLines: number;
  nextOffsetChars: number;
  limitLines: number;
  totalLines: number;
  hasMore: boolean;
  content: string;
}

export interface WorkspaceApplyResult {
  status: "not_requested" | "empty" | "already_applied" | "applied" | "conflict";
  beforeSha?: string;
  afterSha?: string;
  reason?: string;
}

export interface DeliveryResult {
  ticketId: string;
  deliveredCommitSha: string;
  deliveredBranch: string;
  snapshotHash: string | null;
  worktreeCleaned: boolean;
  patchBackupPath: string | null;
  verifiedReachable: boolean;
  workspaceApply: WorkspaceApplyResult;
}
