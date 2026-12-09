import type { CollaborationStatus } from "@chorus/shared";
import type * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Drives the real useWebSocket hook without a DOM: it is rendered once through
 * react-dom/server, with `useEffect` (which SSR skips) replaced by a synchronous
 * call so the connect logic runs; WebSocket is a fake socket.
 */
const mocks = vi.hoisted(() => ({
  sockets: [] as Array<{
    url: string;
    sent: string[];
    readyState: number;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    onerror?: () => void;
    send: (data: string) => void;
    close: () => void;
  }>,
  api: {
    createWebSocketTicket: vi.fn(),
    getMessages: vi.fn(),
    getA2AStatus: vi.fn(),
  },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  const stand = {
    ...actual,
    useEffect: (effect: () => void) => {
      effect();
    },
  };
  return { ...stand, default: stand };
});
vi.mock("@/services/api", () => ({
  api: mocks.api,
  registerConversationNotFoundHandler: () => {},
}));
vi.mock("@/services/env", () => ({ getWsUrl: () => "ws://chorus.test/ws" }));
vi.mock("@/store/uiStore", () => ({
  useUIStore: { getState: () => ({ addToast: vi.fn() }) },
}));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useChatStore } from "@/store/chatStore";
import { useWebSocket } from "./useWebSocket";

function HookHost() {
  useWebSocket(true);
  return null;
}

class FakeWebSocket {
  static readonly OPEN = 1;
  readonly OPEN = 1;
  readonly url: string;
  readonly sent: string[] = [];
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(url: URL) {
    this.url = String(url);
    mocks.sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

const initialState = useChatStore.getState();

function status(conversationId: string, active: boolean): CollaborationStatus {
  return {
    conversationId,
    active,
    runs: active
      ? [
          {
            runId: "run-1",
            state: "running",
            initiator: { type: "user", messageId: "m", agentIds: ["a"] },
            participants: ["a", "b"],
            rounds: { used: 1, max: 12, remaining: 11, limitReached: false },
            time: {
              startedAt: 1,
              elapsedMs: 0,
              limitMs: 1,
              remainingMs: 1,
              callTimeoutMs: 1,
            },
            calls: [],
            lastActivityAt: 1,
          },
        ]
      : [],
  };
}

async function openSocket() {
  renderToStaticMarkup(createElement(HookHost));
  await vi.waitFor(() => expect(mocks.sockets).toHaveLength(1));
  const socket = mocks.sockets[0];
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen?.();
  return socket;
}

describe("useWebSocket collaboration wiring", () => {
  beforeEach(() => {
    mocks.sockets.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("window", { location: { href: "http://chorus.test/" } });
    mocks.api.createWebSocketTicket.mockResolvedValue({ token: "t", id: "i", expiresInMs: 1 });
    mocks.api.getA2AStatus.mockResolvedValue(status("c1", false));
    useChatStore.setState({ ...initialState, currentConversationId: "c1" }, true);
    // Under SSR, store hooks read the server snapshot (zustand's initial state
    // object), so open the conversation there too; restored after each test.
    useChatStore.getInitialState().currentConversationId = "c1";
  });

  afterEach(() => {
    useChatStore.getInitialState().currentConversationId = null;
    vi.unstubAllGlobals();
    useChatStore.setState(initialState, true);
  });

  it("subscribes on first connect and resyncs the snapshot after a reconnect", async () => {
    const socket = await openSocket();

    expect(JSON.parse(socket.sent[0] ?? "{}")).toMatchObject({
      type: "subscribe",
      conversationId: "c1",
    });
    // The initial snapshot is ChatArea's job when the conversation opens.
    expect(mocks.api.getA2AStatus).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      socket.onclose?.();
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(mocks.sockets).toHaveLength(2));
    const reconnected = mocks.sockets[1];
    reconnected.readyState = FakeWebSocket.OPEN;
    reconnected.onopen?.();

    expect(mocks.api.getA2AStatus).toHaveBeenCalledWith("c1", true);
    await vi.waitFor(() =>
      expect(useChatStore.getState().collaborationStatus).toEqual(status("c1", false)),
    );
  });

  it("applies a2a_run_update events to the store", async () => {
    const socket = await openSocket();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "a2a_run_update",
        eventId: "e1",
        conversationId: "c1",
        status: status("c1", true),
      }),
    });
    expect(useChatStore.getState().collaborationStatus?.active).toBe(true);

    socket.onmessage?.({
      data: JSON.stringify({
        type: "a2a_run_update",
        eventId: "e2",
        conversationId: "other",
        status: status("other", true),
      }),
    });
    expect(useChatStore.getState().collaborationStatus?.conversationId).toBe("c1");

    socket.onmessage?.({
      data: JSON.stringify({
        type: "a2a_run_update",
        eventId: "e3",
        conversationId: "c1",
        status: status("c1", false),
      }),
    });
    expect(useChatStore.getState().collaborationStatus?.active).toBe(false);
  });
});
