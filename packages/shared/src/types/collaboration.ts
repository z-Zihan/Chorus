/**
 * Public shape of an in-flight agent collaboration run (mention forwarding),
 * as served by `GET /api/conversations/:id/a2a-status` and pushed with the
 * `a2a_run_update` WebSocket event. Budgets, participants and per-call
 * progress only — never message text or the user's objective.
 */

export type CollaborationCallState = "running" | "done" | "partial" | "error" | "cancelled";
export type CollaborationStopReason = "task_timeout" | "cancelled";

/** One agent invocation that belongs to a run (round 0 = the user's first hop). */
export interface CollaborationCallRecord {
  messageId: string;
  agentId: string;
  round: number;
  state: CollaborationCallState;
  startedAt: number;
  endedAt?: number;
}

export interface CollaborationRunSnapshot {
  runId: string;
  /** `running`, or `stopping` once aborted while calls are still unwinding. */
  state: "running" | "stopping";
  stopReason?: CollaborationStopReason;
  initiator: { type: "user"; messageId: string; agentIds: string[] };
  participants: string[];
  rounds: { used: number; max: number; remaining: number; limitReached: boolean };
  time: {
    startedAt: number;
    /** Elapsed time when the snapshot was taken (server clock). */
    elapsedMs: number;
    limitMs: number;
    remainingMs: number;
    callTimeoutMs: number;
  };
  calls: CollaborationCallRecord[];
  lastActivityAt: number;
}

export interface CollaborationStatus {
  conversationId: string;
  active: boolean;
  runs: CollaborationRunSnapshot[];
}
