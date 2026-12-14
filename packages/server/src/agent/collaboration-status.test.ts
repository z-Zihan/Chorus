import { describe, expect, it } from "vitest";
import {
  buildCollaborationRunSnapshot,
  buildCollaborationStatus,
  type CollaborationRunState,
} from "./collaboration-status";

const T0 = 1_000_000;
const LIMIT = 20 * 60_000;

function run(overrides: Partial<CollaborationRunState> = {}): CollaborationRunState {
  return {
    id: "run-1",
    conversationId: "conv-1",
    rootMessageId: "user-msg",
    maxRounds: 12,
    callTimeoutMs: 5 * 60_000,
    taskTimeoutMs: LIMIT,
    roundsUsed: 0,
    startedAt: T0,
    lastActivityAt: T0,
    calls: [],
    limitNotified: false,
    ...overrides,
  };
}

describe("buildCollaborationStatus", () => {
  it("is inactive when the conversation has no run", () => {
    expect(buildCollaborationStatus("conv-1", [], T0)).toEqual({
      conversationId: "conv-1",
      active: false,
      runs: [],
    });
    // Runs of other conversations are not leaked.
    expect(buildCollaborationStatus("conv-2", [run()], T0)).toEqual({
      conversationId: "conv-2",
      active: false,
      runs: [],
    });
  });

  it("reports a run in its first round", () => {
    const status = buildCollaborationStatus(
      "conv-1",
      [
        run({
          lastActivityAt: T0 + 1_500,
          calls: [
            { messageId: "r1", agentId: "caller", round: 0, state: "running", startedAt: T0 + 10 },
          ],
        }),
      ],
      T0 + 2_000,
    );

    expect(status).toEqual({
      conversationId: "conv-1",
      active: true,
      runs: [
        {
          runId: "run-1",
          state: "running",
          initiator: { type: "user", messageId: "user-msg", agentIds: ["caller"] },
          participants: ["caller"],
          rounds: { used: 0, max: 12, remaining: 12, limitReached: false },
          time: {
            startedAt: T0,
            elapsedMs: 2_000,
            limitMs: LIMIT,
            remainingMs: LIMIT - 2_000,
            callTimeoutMs: 5 * 60_000,
          },
          calls: [
            { messageId: "r1", agentId: "caller", round: 0, state: "running", startedAt: T0 + 10 },
          ],
          lastActivityAt: T0 + 1_500,
        },
      ],
    });
  });

  it("tracks several rounds, participants in first-seen order and the latest activity", () => {
    const snapshot = buildCollaborationRunSnapshot(
      run({
        maxRounds: 3,
        roundsUsed: 3,
        limitNotified: true,
        lastActivityAt: T0 + 100,
        calls: [
          {
            messageId: "r1",
            agentId: "caller",
            round: 0,
            state: "done",
            startedAt: T0,
            endedAt: T0 + 10,
          },
          {
            messageId: "r2",
            agentId: "callee",
            round: 1,
            state: "done",
            startedAt: T0 + 11,
            endedAt: T0 + 20,
          },
          {
            messageId: "r3",
            agentId: "caller",
            round: 2,
            state: "error",
            startedAt: T0 + 21,
            endedAt: T0 + 30,
          },
          { messageId: "r4", agentId: "reviewer", round: 3, state: "running", startedAt: T0 + 400 },
        ],
      }),
      T0 + 500,
    );

    expect(snapshot.participants).toEqual(["caller", "callee", "reviewer"]);
    expect(snapshot.initiator.agentIds).toEqual(["caller"]);
    expect(snapshot.rounds).toEqual({ used: 3, max: 3, remaining: 0, limitReached: true });
    expect(snapshot.calls.map((call) => [call.round, call.state])).toEqual([
      [0, "done"],
      [1, "done"],
      [2, "error"],
      [3, "running"],
    ]);
    // A call start newer than the stored activity time still counts.
    expect(snapshot.lastActivityAt).toBe(T0 + 400);
  });

  it("clamps the wall-clock budget at and past the limit and for a skewed clock", () => {
    const atLimit = buildCollaborationRunSnapshot(run(), T0 + LIMIT);
    expect(atLimit.time).toMatchObject({ elapsedMs: LIMIT, remainingMs: 0 });

    const oneMsBefore = buildCollaborationRunSnapshot(run(), T0 + LIMIT - 1);
    expect(oneMsBefore.time).toMatchObject({ elapsedMs: LIMIT - 1, remainingMs: 1 });

    const past = buildCollaborationRunSnapshot(
      run({ stopReason: "task_timeout" }),
      T0 + LIMIT + 5_000,
    );
    expect(past.time).toMatchObject({ elapsedMs: LIMIT + 5_000, remainingMs: 0 });
    expect(past.state).toBe("stopping");
    expect(past.stopReason).toBe("task_timeout");

    const skewed = buildCollaborationRunSnapshot(run(), T0 - 50);
    expect(skewed.time).toMatchObject({ elapsedMs: 0, remainingMs: LIMIT });
  });

  it("omits finished runs and orders concurrent runs oldest first", () => {
    const status = buildCollaborationStatus(
      "conv-1",
      [
        run({ id: "late", startedAt: T0 + 50 }),
        run({ id: "ended", endedAt: T0 + 40 }),
        run({ id: "early", startedAt: T0 + 10, stopReason: "cancelled" }),
      ],
      T0 + 100,
    );

    expect(status.active).toBe(true);
    expect(status.runs.map((item) => [item.runId, item.state])).toEqual([
      ["early", "stopping"],
      ["late", "running"],
    ]);
    expect(buildCollaborationStatus("conv-1", [run({ endedAt: T0 })], T0).active).toBe(false);
  });

  it("reports a call awaiting the user's confirmation with a copied marker", () => {
    const awaiting = {
      messageId: "thread-1",
      agentId: "callee",
      round: 1,
      state: "awaiting_confirmation" as const,
      startedAt: T0 + 500,
      awaitingConfirmation: { threadId: "thread-1", since: T0 + 500, expiresAt: T0 + 30_500 },
    };
    const state = run({ roundsUsed: 0, calls: [awaiting] });
    const snapshot = buildCollaborationRunSnapshot(state, T0 + 1_000);

    expect(snapshot.state).toBe("running");
    expect(snapshot.calls).toEqual([awaiting]);
    // Waiting for the user does not count as a used round.
    expect(snapshot.rounds.used).toBe(0);
    const copied = snapshot.calls[0]?.awaitingConfirmation;
    if (!copied) throw new Error("Missing awaiting marker");
    copied.since = 0;
    expect(awaiting.awaitingConfirmation.since).toBe(T0 + 500);
  });

  it("returns a copy of call records so callers cannot mutate run state", () => {
    const state = run({
      calls: [{ messageId: "r1", agentId: "caller", round: 0, state: "running", startedAt: T0 }],
    });
    const snapshot = buildCollaborationRunSnapshot(state, T0);
    const [first] = snapshot.calls;
    if (!first) throw new Error("Missing call record");
    first.state = "done";
    expect(state.calls[0]?.state).toBe("running");
  });
});
