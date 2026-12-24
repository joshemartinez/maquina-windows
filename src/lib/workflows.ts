import { invoke } from "@tauri-apps/api/core";
import type { Attachment, RoutineSchedule } from "./team";

export interface WorkflowNode {
  id: string;
  label: string;
  kind: "bot" | "model" | "condition" | "approval" | "output";
  agentId: string;
  text: string;
  model: string;
  provider: string;
  condition: { op: "contains" | "regex" | "json_eq"; value: string; path: string };
  x: number;
  y: number;
}
export interface WorkflowEdge { from: string; to: string; branch: "always" | "true" | "false" }
export interface WorkflowGraph { nodes: WorkflowNode[]; edges: WorkflowEdge[]; maxSeconds: number }
export interface Workflow {
  id: string;
  name: string;
  draft: WorkflowGraph;
  published: WorkflowGraph | null;
  revision: number;
  schedule: RoutineSchedule;
  paused: boolean;
  webhook: string | null;
  webhookUrl?: string | null;
  nextRun: number | null;
  /** earlier publications, oldest first; the newest is the current one */
  versions?: WorkflowVersion[];
}
export interface WorkflowVersion { revision: number; graph: WorkflowGraph; publishedAt: number }
export interface WorkflowStep {
  status: "pending" | "running" | "waiting" | "succeeded" | "skipped" | "failed";
  output: string;
  error: string | null;
  thread: string;
  agentId: string;
  attachments: Attachment[];
  decision: boolean | null;
}
export interface WorkflowRun {
  id: string;
  workflowId: string;
  name: string;
  revision: number;
  graph: WorkflowGraph;
  input: string;
  status: "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted";
  steps: Record<string, WorkflowStep>;
  startedAt: number;
  finishedAt: number | null;
  deadline: number;
  error: string | null;
}

export const workflows = {
  list: () => invoke<Workflow[]>("team_workflows"),
  save: (workflow: Workflow) => invoke<Workflow>("team_workflow_save", { workflow }),
  publish: (id: string) => invoke<Workflow>("team_workflow_publish", { id }),
  /** puts an earlier publication back as the draft */
  restore: (id: string, revision: number) => invoke<Workflow>("team_workflow_restore", { id, revision }),
  run: (id: string, input: string) => invoke<WorkflowRun>("team_workflow_run", { id, input }),
  runs: (id?: string) => invoke<WorkflowRun[]>("team_workflow_runs", { id: id ?? null }),
  cancel: (id: string) => invoke<void>("team_workflow_cancel", { id }),
  approve: (id: string, step: string, approved: boolean) => invoke<void>("team_workflow_approve", { id, step, approved }),
  remove: (id: string) => invoke<void>("team_workflow_delete", { id }),
};
