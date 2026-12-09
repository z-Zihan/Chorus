import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
});
