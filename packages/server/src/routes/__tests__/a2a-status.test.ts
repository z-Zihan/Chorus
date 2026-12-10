import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventHub } from "../../ws/events";
import { buildTestContext, type TestContext } from "./test-app";

describe("GET /api/conversations/:id/a2a-status", () => {
  let context: TestContext;

  beforeEach(async () => {
    context = await buildTestContext();
    // Same loopback pin as conversations.test.ts (#50): never let supertest's
    // implicit wildcard listen race another process on 127.0.0.1.
    await context.app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await context.app.close();
  });

  it("returns 404 for an unknown conversation", async () => {
    const response = await request(context.app.server).get("/api/conversations/missing/a2a-status");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Conversation not found" });
  });

  it("returns an inactive status when no collaboration run is in flight", async () => {
    const conversation = context.repository.createConversation("Idle", "group", [
      "test-agent",
      "second-agent",
    ]);

    const response = await request(context.app.server).get(
      `/api/conversations/${conversation.id}/a2a-status`,
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ conversationId: conversation.id, active: false, runs: [] });
  });

  it("returns the active run snapshot without message content", async () => {
    const conversation = context.repository.createConversation("Busy", "group", [
      "test-agent",
      "second-agent",
    ]);
    const adapter = context.registry.getAdapter("test-agent");
    if (!adapter) throw new Error("Missing test adapter");
    vi.spyOn(adapter, "handleMessage").mockImplementation(async function* (_message, ctx) {
      yield { type: "text", content: "secret progress text" };
      await new Promise<never>((_, reject) => {
        ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), { once: true });
      });
    });

    const task = context.runtime.handleUserMessage(
      conversation.id,
      "confidential objective",
      [],
      "test-agent",
    );
    let replyId = "";
    await vi.waitFor(() => {
      const reply = context.repository
        .listAllMessages(conversation.id)
        .find((message) => message.fromId === "test-agent" && message.status === "thinking");
      expect(reply).toBeDefined();
      replyId = reply?.id ?? "";
    });

    try {
      const response = await request(context.app.server).get(
        `/api/conversations/${conversation.id}/a2a-status`,
      );

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        conversationId: conversation.id,
        active: true,
        runs: [
          {
            state: "running",
            initiator: { type: "user", agentIds: ["test-agent"] },
            participants: ["test-agent"],
            rounds: { used: 0, max: 12, remaining: 12, limitReached: false },
            time: { limitMs: 20 * 60_000, callTimeoutMs: 5 * 60_000 },
            calls: [{ messageId: replyId, agentId: "test-agent", round: 0, state: "running" }],
          },
        ],
      });
      const raw = JSON.stringify(response.body);
      expect(raw).not.toContain("confidential objective");
      expect(raw).not.toContain("secret progress text");
    } finally {
      context.runtime.cancel(replyId);
      await task;
    }

    const after = await request(context.app.server).get(
      `/api/conversations/${conversation.id}/a2a-status`,
    );
    expect(after.body).toEqual({ conversationId: conversation.id, active: false, runs: [] });
  });

  // The status strip's stop button sends the existing WebSocket `cancel`
  // event (handler: runtime.cancel(messageId)) with the run's
  // initiator.messageId, so that id must stop exactly that run.
  describe("stopping a run by its initiator message id", () => {
    function hangUntilAborted() {
      for (const agentId of ["test-agent", "second-agent"]) {
        const adapter = context.registry.getAdapter(agentId);
        if (!adapter) throw new Error(`Missing test adapter ${agentId}`);
        vi.spyOn(adapter, "handleMessage").mockImplementation(async function* (_message, ctx) {
          yield { type: "text", content: "working" };
          await new Promise<never>((_, reject) => {
            ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), {
              once: true,
            });
          });
        });
      }
    }

    // An agent is busy while it streams, so concurrent runs target different agents.
    async function startRun(title: string, agentId = "test-agent") {
      const conversation = context.repository.createConversation(title, "group", [
        "test-agent",
        "second-agent",
      ]);
      const task = context.runtime.handleUserMessage(conversation.id, "objective", [], agentId);
      let initiatorMessageId = "";
      await vi.waitFor(() => {
        const status = context.runtime.getCollaborationStatus(conversation.id);
        expect(status.runs[0]?.calls[0]?.state).toBe("running");
        initiatorMessageId = status.runs[0]?.initiator.messageId ?? "";
      });
      return { conversationId: conversation.id, task, initiatorMessageId };
    }

    it("cancels that conversation's run and leaves other conversations running", async () => {
      hangUntilAborted();
      const target = await startRun("Target");
      const other = await startRun("Other", "second-agent");
      // The test context does not expose its EventHub; observe pushes on the class.
      const published = vi.spyOn(EventHub.prototype, "publish");

      try {
        context.runtime.cancel(target.initiatorMessageId);

        // The cancel is reported as stopping, then the run ends.
        expect(context.runtime.getCollaborationStatus(target.conversationId).runs[0]).toMatchObject(
          { state: "stopping", stopReason: "cancelled" },
        );
        await target.task;
        expect(context.runtime.getCollaborationStatus(target.conversationId)).toEqual({
          conversationId: target.conversationId,
          active: false,
          runs: [],
        });
        await vi.waitFor(() =>
          expect(published).toHaveBeenCalledWith(
            target.conversationId,
            expect.objectContaining({
              type: "a2a_run_update",
              status: expect.objectContaining({ active: false }),
            }),
          ),
        );

        // The other conversation's run is untouched.
        const untouched = context.runtime.getCollaborationStatus(other.conversationId);
        expect(untouched.active).toBe(true);
        expect(untouched.runs[0]).toMatchObject({ state: "running" });
        expect(untouched.runs[0]).not.toHaveProperty("stopReason");
        expect(untouched.runs[0]?.calls[0]?.state).toBe("running");
      } finally {
        published.mockRestore();
        context.runtime.cancel(other.initiatorMessageId);
        await other.task;
      }
    });

    it("returns safely when the run already ended or the id is unknown", async () => {
      hangUntilAborted();
      const run = await startRun("Ended");
      context.runtime.cancel(run.initiatorMessageId);
      await run.task;

      expect(() => context.runtime.cancel(run.initiatorMessageId)).not.toThrow();
      expect(() => context.runtime.cancel("no-such-message")).not.toThrow();
      expect(context.runtime.getCollaborationStatus(run.conversationId).active).toBe(false);
    });
  });
});
