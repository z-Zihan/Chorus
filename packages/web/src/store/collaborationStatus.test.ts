import type { CollaborationStatus, Conversation } from "@chorus/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  api: {
    getMessages: vi.fn(),
    getA2AStatus: vi.fn(),
  },
  loggerWarn: vi.fn(),
}));

vi.mock("@/services/api", () => ({
  api: mocks.api,
  registerConversationNotFoundHandler: () => {},
}));
vi.mock("@/store/agentStore", () => ({
  useAgentStore: { getState: () => ({ agents: [], selectedAgentId: null }) },
}));
vi.mock("@/store/uiStore", () => ({
  useUIStore: { getState: () => ({ addToast: vi.fn() }) },
}));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/utils/logger", () => ({ logger: { error: vi.fn(), warn: mocks.loggerWarn } }));

import { useChatStore } from "./chatStore";

const { api } = mocks;
const initialState = useChatStore.getState();

function activeStatus(conversationId: string, used = 1): CollaborationStatus {
  return {
    conversationId,
    active: true,
    runs: [
      {
        runId: "run-1",
        state: "running",
        initiator: { type: "user", messageId: "m-user", agentIds: ["agent-1"] },
        participants: ["agent-1", "agent-2"],
        rounds: { used, max: 12, remaining: 12 - used, limitReached: false },
        time: {
          startedAt: 1,
          elapsedMs: 5_000,
          limitMs: 1_200_000,
          remainingMs: 1_195_000,
          callTimeoutMs: 300_000,
        },
        calls: [],
        lastActivityAt: 1,
      },
    ],
  };
}

function group(id: string): Conversation {
  return {
    id,
    title: id,
    type: "group",
    a2aMode: "mention",
    agentIds: ["agent-1", "agent-2"],
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  } as Conversation;
}

describe("chat store collaboration status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getMessages.mockResolvedValue([]);
    useChatStore.setState(
      {
        ...initialState,
        groupConversations: [group("c1"), group("c2")],
        currentConversationId: "c1",
      },
      true,
    );
  });

  afterEach(() => {
    useChatStore.setState(initialState, true);
  });

  it("applies a pushed snapshot for the open conversation and stamps the receipt time", () => {
    vi.spyOn(Date, "now").mockReturnValue(42_000);
    useChatStore.getState().applyCollaborationStatus(activeStatus("c1"));
    vi.restoreAllMocks();

    expect(useChatStore.getState().collaborationStatus).toEqual(activeStatus("c1"));
    expect(useChatStore.getState().collaborationReceivedAt).toBe(42_000);
  });

  it("ignores snapshots for other conversations and malformed payloads", () => {
    useChatStore.getState().applyCollaborationStatus(activeStatus("c2"));
    useChatStore.getState().applyCollaborationStatus({} as CollaborationStatus);

    expect(useChatStore.getState().collaborationStatus).toBeNull();
  });

  it("replaces the snapshot with newer ones, including the final inactive one", () => {
    useChatStore.getState().applyCollaborationStatus(activeStatus("c1", 1));
    useChatStore.getState().applyCollaborationStatus(activeStatus("c1", 3));
    expect(useChatStore.getState().collaborationStatus?.runs[0]?.rounds.used).toBe(3);

    useChatStore
      .getState()
      .applyCollaborationStatus({ conversationId: "c1", active: false, runs: [] });
    expect(useChatStore.getState().collaborationStatus).toEqual({
      conversationId: "c1",
      active: false,
      runs: [],
    });
  });

  it("loads the initial snapshot from a2a-status", async () => {
    api.getA2AStatus.mockResolvedValue(activeStatus("c1"));

    await useChatStore.getState().fetchCollaborationStatus("c1");

    expect(api.getA2AStatus).toHaveBeenCalledWith("c1", true);
    expect(useChatStore.getState().collaborationStatus).toEqual(activeStatus("c1"));
  });

  it("does not let a slow initial fetch overwrite a newer pushed update", async () => {
    let resolveFetch: (status: CollaborationStatus) => void = () => {};
    api.getA2AStatus.mockReturnValue(
      new Promise<CollaborationStatus>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const pending = useChatStore.getState().fetchCollaborationStatus("c1");
    useChatStore
      .getState()
      .applyCollaborationStatus({ conversationId: "c1", active: false, runs: [] });
    resolveFetch(activeStatus("c1"));
    await pending;

    expect(useChatStore.getState().collaborationStatus?.active).toBe(false);
  });

  it("keeps the strip hidden when the initial fetch fails", async () => {
    api.getA2AStatus.mockRejectedValue(new Error("offline"));

    await useChatStore.getState().fetchCollaborationStatus("c1");

    expect(useChatStore.getState().collaborationStatus).toBeNull();
    expect(mocks.loggerWarn).toHaveBeenCalled();
  });

  it("clears the snapshot when switching conversations", () => {
    useChatStore.getState().applyCollaborationStatus(activeStatus("c1"));

    useChatStore.getState().setCurrentConversation("c2");

    expect(useChatStore.getState().collaborationStatus).toBeNull();
  });
});
