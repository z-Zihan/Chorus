import { getEventListeners } from "node:events";
import type { HubEnvelope, HubPayload } from "@chorus/shared";
import { describe, expect, it, vi } from "vitest";
import type { AgentRegistry } from "../agent/registry.js";
import type { AgentRuntime } from "../agent/runtime.js";
import type { Repository } from "../db/repository.js";
import type { ConnectionManager } from "./connection-manager.js";
import { decryptPayload, encryptPayload, generateHubKeypair, signEnvelope } from "./crypto.js";
import type { DirectoryService } from "./directory.js";
import type { HubIdentity } from "./identity.js";
import { HubMessageRouter } from "./message-router.js";
import { OfflineStore } from "./offline-store.js";
import type { RelayClient } from "./relay-client.js";
import { TrustStore } from "./trust-store.js";

describe("HubMessageRouter trust checks", () => {
  it("drops an envelope from a blocked Hub before decrypting or dispatching it", async () => {
    const relayClient = {
      onMessage: vi.fn(),
      onOfflineMessages: vi.fn(),
      onPresence: vi.fn(),
    } as unknown as RelayClient;
    const registry = {
      getHubPublicKey: vi.fn(),
      setHubPublicKey: vi.fn(),
    } as unknown as AgentRegistry;
    const runtime = {
      handleHubMessage: vi.fn(),
      handleRemoteA2ACall: vi.fn(),
    } as unknown as AgentRuntime;
    const trustStore = new TrustStore();
    trustStore.block("blocked-hub");
    const router = new HubMessageRouter(
      {} as HubIdentity,
      registry,
      runtime,
      relayClient,
      {} as ConnectionManager,
      { id: "local-user", name: "Local User" },
      {} as DirectoryService,
      trustStore,
      { getAgentRow: vi.fn() } as unknown as Repository,
    );
    const envelope: HubEnvelope = {
      id: "message-1",
      from: "blocked-hub",
      to: "local-hub",
      type: "direct",
      timestamp: Date.now(),
      nonce: "invalid",
      ciphertext: "invalid",
      signature: "invalid",
    };

    await expect(router.onEnvelope(envelope, relayClient)).resolves.toBeUndefined();
    expect(registry.getHubPublicKey).not.toHaveBeenCalled();
    expect(runtime.handleHubMessage).not.toHaveBeenCalled();
    expect(runtime.handleRemoteA2ACall).not.toHaveBeenCalled();
  });
});

describe("HubMessageRouter transport state", () => {
  it("keeps Relay delivery separate from encrypted execution acknowledgements", () => {
    let onTransportStatus:
      | ((update: {
          messageId: string;
          status: "queued" | "delivered" | "failed";
          timestamp: number;
        }) => void)
      | undefined;
    const relayClient = {
      onMessage: vi.fn(),
      onOfflineMessages: vi.fn(),
      onPresence: vi.fn(),
      onTransportStatus: vi.fn((listener) => {
        onTransportStatus = listener;
        return () => undefined;
      }),
    } as unknown as RelayClient;
    const store = new OfflineStore();
    const envelope: HubEnvelope = {
      id: "envelope-1",
      from: "local-hub",
      to: "remote-hub",
      type: "direct",
      timestamp: 1_000,
      nonce: "nonce",
      ciphertext: "ciphertext",
      signature: "signature",
    };
    store.queue(envelope, "local-hub", "remote-hub");
    const router = new HubMessageRouter(
      {} as HubIdentity,
      {} as AgentRegistry,
      {} as AgentRuntime,
      relayClient,
      {} as ConnectionManager,
      { id: "local-user", name: "Local User" },
      {} as DirectoryService,
      new TrustStore(),
      { listRoomIds: vi.fn(() => []) } as unknown as Repository,
      undefined,
      store,
    );

    onTransportStatus?.({ messageId: envelope.id, status: "queued", timestamp: 1_100 });
    expect(store.get(envelope.id)?.status).toBe("queued");
    onTransportStatus?.({ messageId: envelope.id, status: "delivered", timestamp: 1_200 });
    expect(store.get(envelope.id)?.status).toBe("delivered");
    // A transport failure is a network condition, not a business outcome: the
    // message falls back to queued and is retried (receiver dedup prevents
    // re-execution) instead of being terminally marked as an execution error.
    onTransportStatus?.({ messageId: envelope.id, status: "failed", timestamp: 1_300 });
    expect(store.get(envelope.id)?.status).toBe("queued");
    router.destroy();
  });
});

describe("HubMessageRouter lifecycle", () => {
  it("unsubscribes every Relay listener on destroy and tolerates a second call", () => {
    const onMessage = vi.fn(() => vi.fn());
    const onOfflineMessages = vi.fn(() => vi.fn());
    const onPresence = vi.fn(() => vi.fn());
    const onStateChange = vi.fn(() => vi.fn());
    const onRoomMembers = vi.fn(() => vi.fn());
    const onTransportStatus = vi.fn(() => vi.fn());
    const relayClient = {
      onMessage,
      onOfflineMessages,
      onPresence,
      onStateChange,
      onRoomMembers,
      onTransportStatus,
    } as unknown as RelayClient;
    const router = new HubMessageRouter(
      {} as HubIdentity,
      {} as AgentRegistry,
      {} as AgentRuntime,
      relayClient,
      {} as ConnectionManager,
      { id: "local-user", name: "Local User" },
      {} as DirectoryService,
      new TrustStore(),
      { listRoomIds: vi.fn(() => []) } as unknown as Repository,
      undefined,
      new OfflineStore(),
    );

    router.destroy();

    expect(onMessage.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(onOfflineMessages.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(onPresence.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(onStateChange.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(onRoomMembers.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(onTransportStatus.mock.results[0]?.value).toHaveBeenCalledTimes(1);

    expect(() => router.destroy()).not.toThrow();
  });
});

describe("HubMessageRouter execution acknowledgements", () => {
  it("emits accepted and done separately from the transport receipt", async () => {
    const sender = await generateHubKeypair();
    const recipient = await generateHubKeypair();
    const sent: HubEnvelope[] = [];
    const relayClient = {
      onMessage: vi.fn(),
      onOfflineMessages: vi.fn(),
      onPresence: vi.fn(),
      onTransportStatus: vi.fn(),
    } as unknown as RelayClient;
    const registry = {
      getHubPublicKey: vi.fn(() => sender.publicKey),
      setHubPublicKey: vi.fn(),
      isHubInRoom: vi.fn(() => true),
    } as unknown as AgentRegistry;
    const runtime = {
      handleHubMessage: vi.fn().mockResolvedValue("Remote result"),
    } as unknown as AgentRuntime;
    const connectionManager = {
      getActivePath: vi.fn(() => "relay"),
      sendEnvelope: vi.fn(async (_hubId: string, envelope: HubEnvelope) => {
        sent.push(envelope);
        return true;
      }),
    } as unknown as ConnectionManager;
    const trustStore = new TrustStore();
    trustStore.completePairing(sender.publicKey, {
      userId: "remote-user",
      userName: "Remote User",
      userPublicKey: sender.publicKey,
    });
    const router = new HubMessageRouter(
      {
        hubId: recipient.publicKey,
        getPublicKey: () => recipient.publicKey,
        getSecretKey: async () => recipient.secretKey,
      } as HubIdentity,
      registry,
      runtime,
      relayClient,
      connectionManager,
      { id: "local-user", name: "Local User" },
      {} as DirectoryService,
      trustStore,
      {
        getAgentRow: vi.fn(),
        listRoomIds: vi.fn(() => []),
        listConversations: vi.fn(() => [
          { id: "local-room", type: "cross_hub", relayRoomId: "conversation-1" },
        ]),
      } as unknown as Repository,
    );
    const payload: HubPayload = {
      protocolVersion: 2,
      messageType: "chat",
      conversationId: "conversation-1",
      messageId: "payload-1",
      content: "Hello",
      fromUserId: "remote-user",
      fromUserName: "Remote User",
    };
    const encrypted = await encryptPayload(payload, recipient.publicKey, sender.secretKey);
    const unsigned: Omit<HubEnvelope, "signature"> = {
      id: "envelope-1",
      from: sender.publicKey,
      to: recipient.publicKey,
      type: "direct",
      timestamp: 1_000,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
    };
    const envelope: HubEnvelope = {
      ...unsigned,
      signature: await signEnvelope(unsigned, sender.secretKey),
    };

    await router.onEnvelope(envelope, relayClient);
    const outboundPayloads = await Promise.all(
      sent.map((item) =>
        decryptPayload<HubPayload>(
          item.ciphertext,
          item.nonce,
          recipient.publicKey,
          sender.secretKey,
        ),
      ),
    );
    expect(outboundPayloads.map((item) => [item.messageType, item.metadata?.status])).toEqual([
      ["delivery_ack", "accepted"],
      ["delivery_ack", "done"],
      ["chat", undefined],
    ]);
    expect(outboundPayloads[0]?.metadata).toMatchObject({
      envelopeId: envelope.id,
      messageId: payload.messageId,
    });
    router.destroy();
  });
});

describe("HubMessageRouter remote call cancellation", () => {
  function createRouter() {
    const relayClient = {
      onMessage: vi.fn(),
      onOfflineMessages: vi.fn(),
      onPresence: vi.fn(),
    } as unknown as RelayClient;
    const router = new HubMessageRouter(
      {} as HubIdentity,
      {} as AgentRegistry,
      {} as AgentRuntime,
      relayClient,
      {} as ConnectionManager,
      { id: "local-user", name: "Local User" },
      {} as DirectoryService,
      new TrustStore(),
      { listRoomIds: vi.fn(() => []) } as unknown as Repository,
    );
    const handleOutbound = vi
      .spyOn(router, "handleOutbound")
      .mockImplementation(async (_hubId, message) =>
        typeof message === "string" ? "chat" : message.messageId,
      );
    return { router, handleOutbound };
  }

  it("sends a2a_cancel for the call to the remote Hub when the caller's signal aborts", async () => {
    const { router, handleOutbound } = createRouter();
    const controller = new AbortController();

    const call = router.callRemoteAgent("remote-hub", "user", "reviewer", "Review", {
      conversationId: "conversation-1",
      history: [],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(handleOutbound).toHaveBeenCalledTimes(1));
    const callId = (handleOutbound.mock.calls[0]?.[1] as { messageId: string }).messageId;
    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));

    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(handleOutbound).toHaveBeenCalledTimes(2);
    expect(handleOutbound.mock.calls[1]?.[0]).toBe("remote-hub");
    expect(handleOutbound.mock.calls[1]?.[1]).toMatchObject({
      messageType: "a2a_cancel",
      content: callId,
      metadata: { correlationId: callId },
    });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    router.destroy();
  });

  it("does not send the a2a_call at all when the caller's signal has already aborted", async () => {
    const { router, handleOutbound } = createRouter();
    const controller = new AbortController();
    const reason = new DOMException("Agent collaboration cancelled", "AbortError");
    controller.abort(reason);
    const statuses: unknown[] = [];

    const call = router.callRemoteAgent(
      "remote-hub",
      "user",
      "reviewer",
      "Review",
      { conversationId: "conversation-1", history: [], signal: controller.signal },
      (status) => statuses.push(status),
    );

    await expect(call).rejects.toBe(reason);
    // Nothing reaches the remote Hub: no a2a_call to execute, so no a2a_cancel
    // is needed either.
    expect(handleOutbound).not.toHaveBeenCalled();
    expect(router.pendingCount).toBe(0);
    expect(statuses).toEqual([]);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    router.destroy();
  });

  it("rejects an already-aborted call with an AbortError when the signal carries no Error reason", async () => {
    const { router, handleOutbound } = createRouter();
    const controller = new AbortController();
    controller.abort("stopped");

    const call = router.callRemoteAgent("remote-hub", "user", "reviewer", "Review", {
      conversationId: "conversation-1",
      history: [],
      signal: controller.signal,
    });

    await expect(call).rejects.toMatchObject({
      name: "AbortError",
      message: "Remote Agent call aborted",
    });
    expect(handleOutbound).not.toHaveBeenCalled();
    expect(router.pendingCount).toBe(0);
    router.destroy();
  });

  function completeCall(router: HubMessageRouter, callId: string, content: string, error?: Error) {
    // Same settle path an inbound a2a_response for this call takes.
    (
      router as unknown as {
        settlePending(messageId: string, content: string, error?: Error): void;
      }
    ).settlePending(callId, content, error);
  }

  it("does not send a2a_cancel when the caller's signal aborts after the call has finished", async () => {
    const { router, handleOutbound } = createRouter();
    const controller = new AbortController();

    const call = router.callRemoteAgent("remote-hub", "user", "reviewer", "Review", {
      conversationId: "conversation-1",
      history: [],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(handleOutbound).toHaveBeenCalledTimes(1));
    const callId = (handleOutbound.mock.calls[0]?.[1] as { messageId: string }).messageId;
    completeCall(router, callId, "Reviewed");
    await expect(call).resolves.toBe("Reviewed");

    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));

    expect(handleOutbound).toHaveBeenCalledTimes(1);
    expect(handleOutbound.mock.calls[0]?.[1]).toMatchObject({ messageType: "a2a_call" });
    router.destroy();
  });

  it("leaves no abort listener behind on a long-lived signal across repeated calls", async () => {
    const { router, handleOutbound } = createRouter();
    const controller = new AbortController();
    const baseline = getEventListeners(controller.signal, "abort").length;

    for (let round = 1; round <= 3; round += 1) {
      const call = router.callRemoteAgent("remote-hub", "user", "reviewer", `Review ${round}`, {
        conversationId: "conversation-1",
        history: [],
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(handleOutbound).toHaveBeenCalledTimes(round));
      // While the call is in flight it does listen (response wait + cancel).
      expect(getEventListeners(controller.signal, "abort").length).toBeGreaterThan(baseline);
      const callId = (handleOutbound.mock.calls[round - 1]?.[1] as { messageId: string }).messageId;
      // The middle call fails remotely: an error response must clean up too.
      if (round === 2) {
        completeCall(router, callId, "", new Error("Remote agent failed"));
        await expect(call).rejects.toThrow("Remote agent failed");
      } else {
        completeCall(router, callId, `Reviewed ${round}`);
        await expect(call).resolves.toBe(`Reviewed ${round}`);
      }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(baseline);
    }
    controller.abort();
    expect(handleOutbound).toHaveBeenCalledTimes(3);
    router.destroy();
  });
});
