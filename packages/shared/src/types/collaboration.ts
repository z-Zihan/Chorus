/**
 * Public shape of an in-flight agent collaboration run (mention forwarding),
 * as served by `GET /api/conversations/:id/a2a-status` and pushed with the
 * `a2a_run_update` WebSocket event. Budgets, participants and per-call
 * progress only — never message text or the user's objective.
 */

/**
 * `awaiting_confirmation`: the call is held by the A2A permission gate
 * (`confirm` mode) until the user approves the forward. It returns to
 * `running` once approved; a rejected or expired forward ends the way it
 * did before this state existed.
 */
export type CollaborationCallState =
  "running" | "awaiting_confirmation" | "done" | "partial" | "error" | "cancelled";
export type CollaborationStopReason = "task_timeout" | "cancelled";

/** One agent invocation that belongs to a run (round 0 = the user's first hop). */
export interface CollaborationCallRecord {
  messageId: string;
  agentId: string;
  round: number;
  state: CollaborationCallState;
  startedAt: number;
  endedAt?: number;
  /**
   * Present only while `state` is `awaiting_confirmation`: the pending
   * confirmation's thread id (the `a2a_confirmation_required` event and
   * `confirmA2A` key), when the wait began and when it expires (the same
   * `expiresAt` as that event; the gate rejects the forward at that time).
   */
  awaitingConfirmation?: { threadId: string; since: number; expiresAt: number };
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
