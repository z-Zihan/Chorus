/**
 * Read-only view of in-flight agent collaboration runs (mention forwarding).
 *
 * The runtime keeps a `CollaborationRun` per user message in memory; this
 * module turns that bookkeeping into a snapshot that is safe to expose over
 * the API: budgets, participants and per-call progress only — never message
 * text or the user's objective.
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

/** The subset of runtime run state the snapshot is derived from. */
export interface CollaborationRunState {
  id: string;
  conversationId: string;
  rootMessageId: string;
  maxRounds: number;
  callTimeoutMs: number;
  taskTimeoutMs: number;
  roundsUsed: number;
  startedAt: number;
  lastActivityAt: number;
  calls: readonly CollaborationCallRecord[];
  limitNotified: boolean;
  /** Set once the run's abort controller fired (wall clock or user cancel). */
  stopReason?: CollaborationStopReason;
  /** Set when the run has been torn down; such runs are not reported. */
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

export function buildCollaborationRunSnapshot(
  run: CollaborationRunState,
  now: number,
): CollaborationRunSnapshot {
  const elapsedMs = Math.max(0, now - run.startedAt);
  const participants: string[] = [];
  for (const call of run.calls) {
    if (!participants.includes(call.agentId)) participants.push(call.agentId);
  }
  const lastCallActivity = run.calls.reduce(
    (latest, call) => Math.max(latest, call.endedAt ?? call.startedAt),
    run.startedAt,
  );
  return {
    runId: run.id,
    state: run.stopReason ? "stopping" : "running",
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    initiator: {
      type: "user",
      messageId: run.rootMessageId,
      agentIds: [
        ...new Set(run.calls.filter((call) => call.round === 0).map((call) => call.agentId)),
      ],
    },
    participants,
    rounds: {
      used: run.roundsUsed,
      max: run.maxRounds,
      remaining: Math.max(0, run.maxRounds - run.roundsUsed),
      limitReached: run.limitNotified || run.roundsUsed >= run.maxRounds,
    },
    time: {
      startedAt: run.startedAt,
      elapsedMs,
      limitMs: run.taskTimeoutMs,
      remainingMs: Math.max(0, run.taskTimeoutMs - elapsedMs),
      callTimeoutMs: run.callTimeoutMs,
    },
    calls: run.calls.map((call) => ({ ...call })),
    lastActivityAt: Math.max(run.lastActivityAt, lastCallActivity),
  };
}

/**
 * Snapshot every unfinished run of a conversation, oldest first. A
 * conversation can have several concurrent runs (one per user message).
 */
export function buildCollaborationStatus(
  conversationId: string,
  runs: Iterable<CollaborationRunState>,
  now: number,
): CollaborationStatus {
  const snapshots = [...runs]
    .filter((run) => run.conversationId === conversationId && run.endedAt === undefined)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((run) => buildCollaborationRunSnapshot(run, now));
  return { conversationId, active: snapshots.length > 0, runs: snapshots };
}
