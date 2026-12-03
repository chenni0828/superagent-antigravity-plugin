export type WorkflowMode = "ordinary" | "enhanced";
export type WorkflowStatus = "planning" | "active" | "waiting_user" | "awaiting_acceptance" | "completed";
export interface RoutingDefaults {
  frontend: string;
  backend: string;
  search: string;
  reviewCodex: string;
  reviewGemini: string;
}
export interface AcceptanceCheck {
  id: string;
  label: string;
  kind: "inspection" | "build" | "test" | "device";
  required: boolean;
  command?: string;
  requiredCapabilities?: string[];
}
export interface CheckResult {
  id: string;
  result: "passed" | "failed" | "blocked" | "not_run";
  detail: string;
  label?: string;
  kind?: AcceptanceCheck["kind"];
  eventId?: number;
  runId?: string;
}

export interface PlanItem {
  id: string;
  stageId: string;
  title: string;
  role: "explore" | "plan" | "implement";
  domain?: "frontend" | "backend" | "search" | "general";
  preferredProfileId?: string;
  acceptance: string;
  dependencies: string[];
  requiredCapabilities?: string[];
  checks?: AcceptanceCheck[];
}

export interface WorkflowItem extends PlanItem {
  revision: number;
  status: "planned" | "created" | "running" | "verifying" | "review" | "blocked" | "delivered";
  ticketId: string | null;
  runId: string | null;
  candidateSha: string | null;
  reviewTicketId: string | null;
  reviewRunId: string | null;
  verifierTicketId: string | null;
  verifierRunId: string | null;
  verifierProfile: string | null;
  verifierReportUri: string | null;
  reportUri: string | null;
  verification: string | null;
  baseSha: string | null;
  owner: string | null;
  checkResults: CheckResult[];
  guidance?: { status: string; report?: string | null; reportUri?: string | null; handler?: string | null };
}

export interface WorkflowSnapshot {
  integration: {worktreePath:string;baseSha:string;tipSha:string;state:"active"|"merged"|"discarded";mainSha:string|null;cleanupError:string|null} | null;
  id: string;
  conversationId: string;
  workspaceRoot: string;
  goal: string;
  mode: WorkflowMode;
  status: WorkflowStatus;
  version: number;
  question: string | null;
  items: WorkflowItem[];
  events: Array<{id: number; kind: string; message: string; createdAt: string; model: string | null}>;
}
