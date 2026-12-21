import type { AppConfig, HubEnvelope, HubPayload, StreamChunk } from "@chorus/shared";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { AgentRegistry as AgentRegistryType } from "../agent/registry.js";
import { AgentRegistry } from "../agent/registry.js";
import { AgentRuntime } from "../agent/runtime.js";
import { createDatabase, type DatabaseContext } from "../db/index.js";
import { Repository } from "../db/repository.js";
import { EventHub } from "../ws/events.js";
import type { ConnectionManager } from "./connection-manager.js";
import { encryptPayload, generateHubKeypair, signEnvelope } from "./crypto.js";
import type { DirectoryService } from "./directory.js";
import type { HubIdentity } from "./identity.js";
import {
  CANCEL_TOMBSTONE_TTL_MS,
  HubMessageRouter,
  MAX_CANCEL_TOMBSTONES,
} from "./message-router.js";
import type { RelayClient } from "./relay-client.js";
import { TrustStore } from "./trust-store.js";

/**
 * The receiving side of remote A2A cancellation, end to end across two real
 * HubMessageRouter instances joined by an in-memory transport:
 *
 *   Hub A (caller) ── a2a_call / a2a_cancel ──▶ Hub B (callee, real AgentRuntime)
 *
 * Hub A only routes (its runtime is never reached: responses settle its
 * pending call inside the router). Hub B runs the real AgentRuntime → A2ABus →
 * adapter chain, so an a2a_cancel has to travel through the real receive code
 * to reach the adapter's AbortSignal.
 */

const config: AppConfig = {
  port: 0,
  dbPath: ":memory:",
  cors: { origin: [] },
  auth: { enabled: false, tokens: {} },
  history: { maxMessages: 20, maxTokens: 8_000 },
  agents: [{ id: "callee", name: "Callee", type: "mock", config: { delayMs: 0 } }],
};

type Keypair = Awaited<ReturnType<typeof generateHubKeypair>>;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function identityOf(keys: Keypair): HubIdentity {
  return {
    hubId: keys.publicKey,
    getPublicKey: () => keys.publicKey,
    getSecretKey: async () => keys.secretKey,
  } as HubIdentity;
}

function relayStub() {
  let offlineListener: ((envelopes: HubEnvelope[]) => void) | undefined;
  const relayClient = {
    onMessage: vi.fn(() => () => undefined),
    onOfflineMessages: vi.fn((listener: (envelopes: HubEnvelope[]) => void) => {
      offlineListener = listener;
      return () => undefined;
    }),
    onPresence: vi.fn(() => () => undefined),
    sendTransportReceipt: vi.fn(),
  } as unknown as RelayClient;
  return {
    relayClient,
    deliverOffline: (envelopes: HubEnvelope[]) => offlineListener?.(envelopes),
  };
}

/** Seal a payload from `from` to `to` the way a peer Hub would put it on the wire. */
async function seal(from: Keypair, to: Keypair, payload: HubPayload): Promise<HubEnvelope> {
  const encrypted = await encryptPayload(payload, to.publicKey, from.secretKey);
  const unsigned: Omit<HubEnvelope, "signature"> = {
    id: crypto.randomUUID(),
    from: from.publicKey,
    to: to.publicKey,
    type: "direct",
    timestamp: Date.now(),
    nonce: encrypted.nonce,
    ciphertext: encrypted.ciphertext,
  };
  return { ...unsigned, signature: await signEnvelope(unsigned, from.secretKey) };
}

describe("HubMessageRouter receiving a2a_cancel", () => {
  let database: DatabaseContext;
  let repository: Repository;
  let registry: AgentRegistry;
  let runtime: AgentRuntime;
  let roomId: string;
  let hubA: Keypair;
  let hubB: Keypair;
  let hubC: Keypair;
  let routerA: HubMessageRouter;
  let routerB: HubMessageRouter;
  /** Hub B's router repository stub (no early-cancel persistence). */
  let baseRouterRepository: Repository;
  /** Replace Hub B's router with a fresh instance, as a Hub restart would. */
  let restartB: (repositoryForB?: Repository) => void;
  let relayB: ReturnType<typeof relayStub>;
  /** Envelopes for Hub B are held here instead of delivered while B is "offline". */
  let heldForB: HubEnvelope[] | undefined;
  /** Errors thrown out of either router's onEnvelope (the relay would log and drop them). */
  let routingErrors: unknown[];
  let outboundA: MockInstance<HubMessageRouter["handleOutbound"]>;
  let outboundB: MockInstance<HubMessageRouter["handleOutbound"]>;
  /** Every abort signal the callee adapter was handed, in call order. */
  let adapterSignals: AbortSignal[];
  /** Resolved once the callee adapter has produced its first chunk. */
  let adapterStarted: Deferred;
  /** Chunks the callee adapter yields after it observed its signal abort. */
  let lateYields: number;

  beforeEach(async () => {
    [hubA, hubB, hubC] = await Promise.all([
      generateHubKeypair(),
      generateHubKeypair(),
      generateHubKeypair(),
    ]);
    routingErrors = [];
    heldForB = undefined;
    adapterSignals = [];
    adapterStarted = deferred();
    lateYields = 0;

    database = createDatabase(":memory:");
    repository = new Repository(database);
    await repository.getOrCreateLocalUser("Hub B User");
    registry = new AgentRegistry(repository);
    await registry.initialize(config.agents);
    runtime = new AgentRuntime(repository, registry, new EventHub(), config);
    // The inbound call's protocol conversation id is the Room's relay id; using a
    // real local conversation id for it lets the receiving permission gate apply.
    roomId = repository.createConversation("Cross-Hub room", "group", ["callee"]).id;

    const callee = registry.getAdapter("callee");
    if (!callee) throw new Error("Missing callee adapter");
    // A long-running callee: one chunk, then it waits until its signal aborts
    // and tries to keep talking afterwards.
    vi.spyOn(callee, "handleA2ACall").mockImplementation(async function* (
      _from: string,
      _message: string,
      context: { signal?: AbortSignal },
    ): AsyncGenerator<StreamChunk> {
      const signal = context.signal;
      if (!signal) throw new Error("A2A call reached the adapter without a signal");
      adapterSignals.push(signal);
      yield { type: "text", content: "partial " };
      adapterStarted.resolve();
      if (!signal.aborted) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      lateYields += 1;
      yield { type: "text", content: "late output after cancel" };
      yield { type: "done", content: "" };
    });

    const routers = new Map<string, HubMessageRouter>();
    const relayA = relayStub();
    relayB = relayStub();
    const transportFor = (): ConnectionManager =>
      ({
        getActivePath: vi.fn(() => "p2p"),
        sendEnvelope: vi.fn(async (toHubId: string, envelope: HubEnvelope) => {
          if (toHubId === hubB.publicKey && heldForB) {
            heldForB.push(envelope);
            return true;
          }
          const target = routers.get(toHubId);
          if (!target) return false;
          const relay = toHubId === hubB.publicKey ? relayB.relayClient : relayA.relayClient;
          void target.onEnvelope(envelope, relay).catch((error: unknown) => {
            routingErrors.push(error);
          });
          return true;
        }),
      }) as unknown as ConnectionManager;
    const routerRegistry = (peers: Keypair[]): AgentRegistryType =>
      ({
        getHubPublicKey: vi.fn((hubId: string) =>
          peers.some((peer) => peer.publicKey === hubId) ? hubId : undefined,
        ),
        setHubPublicKey: vi.fn(),
        isHubInRoom: vi.fn(() => true),
      }) as unknown as AgentRegistryType;
    const routerRepository = {
      getAgentRow: vi.fn((agentId: string) =>
        agentId === "callee" ? { id: "callee", ownerType: "local", disabled: false } : undefined,
      ),
      getConversationMembers: vi.fn(() => [{ id: "callee", visibility: "public" }]),
      listConversations: vi.fn(() => [{ id: roomId, type: "cross_hub", relayRoomId: roomId }]),
      getConversation: vi.fn(() => undefined),
      listRoomIds: vi.fn(() => []),
    } as unknown as Repository;

    const trustA = new TrustStore();
    trustA.completePairing(hubB.publicKey, {
      userId: "user-b",
      userName: "User B",
      userPublicKey: hubB.publicKey,
    });
    const trustB = new TrustStore();
    trustB.completePairing(hubA.publicKey, {
      userId: "user-a",
      userName: "User A",
      userPublicKey: hubA.publicKey,
    });
    // Hub C is a second, equally trusted peer of Hub B — but not the caller.
    trustB.completePairing(hubC.publicKey, {
      userId: "user-c",
      userName: "User C",
      userPublicKey: hubC.publicKey,
    });

    routerA = new HubMessageRouter(
      identityOf(hubA),
      routerRegistry([hubB]),
      {} as AgentRuntime,
      relayA.relayClient,
      transportFor(),
      { id: "user-a", name: "User A" },
      {} as DirectoryService,
      trustA,
      routerRepository,
    );
    baseRouterRepository = routerRepository;
    restartB = (repositoryForB = routerRepository) => {
      (routerB as HubMessageRouter | undefined)?.destroy();
      routerB = new HubMessageRouter(
        identityOf(hubB),
        routerRegistry([hubA, hubC]),
        runtime,
        relayB.relayClient,
        transportFor(),
        { id: "user-b", name: "User B" },
        {} as DirectoryService,
        trustB,
        repositoryForB,
      );
      routers.set(hubB.publicKey, routerB);
      outboundB = vi.spyOn(routerB, "handleOutbound");
    };
    routers.set(hubA.publicKey, routerA);
    outboundA = vi.spyOn(routerA, "handleOutbound");
    restartB();
  });

  afterEach(() => {
    routerA.destroy();
    routerB.destroy();
    routerB = undefined as unknown as HubMessageRouter;
    database.sqlite.close();
    vi.restoreAllMocks();
  });

  /** Start a call from Hub A to Hub B's callee; returns the settled result and its call id. */
  async function startCall(signal?: AbortSignal) {
    const result = routerA
      .callRemoteAgent(hubB.publicKey, "user", "callee", "Please review", {
        conversationId: roomId,
        history: [],
        a2aThreadId: `thread-${crypto.randomUUID()}`,
        signal,
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    await vi.waitFor(() =>
      expect(outboundA.mock.calls.some(([, m]) => isPayload(m, "a2a_call"))).toBe(true),
    );
    const call = outboundA.mock.calls.find(([, m]) => isPayload(m, "a2a_call"))?.[1];
    if (!isPayload(call, "a2a_call")) throw new Error("No a2a_call sent");
    return { result, callId: call.messageId };
  }

  /** Payloads Hub B sent back to Hub A for one call (acks and the response). */
  function repliesFromB(callId: string) {
    return outboundB.mock.calls
      .map(([toHubId, message]) => ({ toHubId, message }))
      .filter(
        ({ message }) =>
          typeof message !== "string" &&
          (message.metadata?.correlationId === callId || message.metadata?.messageId === callId),
      )
      .map(({ toHubId, message }) => ({
        toHubId,
        ...(message as Exclude<typeof message, string>),
      }));
  }

  function responsesFromB(callId: string) {
    return repliesFromB(callId).filter((reply) => reply.messageType === "a2a_response");
  }

  function executionAcksFromB(callId: string) {
    return repliesFromB(callId)
      .filter((reply) => reply.messageType === "delivery_ack")
      .map((reply) => reply.metadata?.status);
  }

  /** Send an a2a_cancel to Hub B as `from` would, with explicit content/metadata. */
  async function sendCancel(
    from: Keypair,
    fromUserId: string,
    content: string | undefined,
    metadata: Record<string, unknown> | undefined,
  ) {
    const envelope = await seal(from, hubB, {
      protocolVersion: 2,
      messageType: "a2a_cancel",
      conversationId: roomId,
      messageId: crypto.randomUUID(),
      content,
      metadata,
      fromUserId,
      fromUserName: fromUserId,
    });
    await routerB.onEnvelope(envelope, relayB.relayClient);
  }

  it("aborts the running callee when the caller's a2a_cancel arrives, and reports the call cancelled", async () => {
    const controller = new AbortController();
    const { result, callId } = await startCall(controller.signal);
    await adapterStarted.promise;
    expect(adapterSignals).toHaveLength(1);
    expect(adapterSignals[0]?.aborted).toBe(false);

    // The real sender path: aborting the caller's signal makes Hub A send a2a_cancel.
    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));

    await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
    await expect(result).resolves.toMatchObject({ ok: false, error: { name: "AbortError" } });
    await vi.waitFor(() => expect(responsesFromB(callId)).toHaveLength(1));
    // The cancel reaches B over the real receive path and is attributed to the caller.
    expect(outboundA.mock.calls.filter(([, m]) => isPayload(m, "a2a_cancel"))).toHaveLength(1);
    // Hub B reports the call as failed with the peer-cancel reason, not as a reply.
    expect(responsesFromB(callId)[0]).toMatchObject({
      toHubId: hubA.publicKey,
      content: "Remote A2A call cancelled by peer",
      metadata: { correlationId: callId, error: true },
    });
    expect(executionAcksFromB(callId)).toEqual(["accepted", "error"]);
    // The adapter did try to keep talking after the abort, but none of that
    // output leaks into what B sends back.
    await vi.waitFor(() => expect(lateYields).toBe(1));
    expect(
      repliesFromB(callId).some((reply) => reply.content?.includes("late output after cancel")),
    ).toBe(false);
    // Nothing more trickles out once the call settled.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(responsesFromB(callId)).toHaveLength(1);
    expect(routingErrors).toEqual([]);
  });

  it("resolves a confirm-mode wait as cancelled when the caller's a2a_cancel arrives before execution", async () => {
    runtime.setA2APermission(roomId, "confirm");
    const controller = new AbortController();
    const { result, callId } = await startCall(controller.signal);
    // B is waiting for its user to confirm: the call is in flight but the
    // callee adapter has not started.
    await vi.waitFor(() => expect(executionAcksFromB(callId)).toEqual(["accepted"]));
    expect(adapterSignals).toHaveLength(0);

    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));

    await expect(result).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(responsesFromB(callId)).toHaveLength(1));
    // The callee never runs, and the pending confirmation is withdrawn.
    expect(adapterSignals).toHaveLength(0);
    expect(runtime.confirmA2A(callThreadId(callId), true)).toBe(false);
    // B reports the withdrawn call as failed with the peer-cancel reason, the
    // same as a cancel during execution, not as a refusal reply.
    expect(responsesFromB(callId)[0]).toMatchObject({
      content: "Remote A2A call cancelled by peer",
      metadata: { correlationId: callId, error: true },
    });
    expect(executionAcksFromB(callId)).toEqual(["accepted", "error"]);
    expect(routingErrors).toEqual([]);

    function callThreadId(id: string): string {
      const call = outboundA.mock.calls.find(
        ([, m]) => isPayload(m, "a2a_call") && m.messageId === id,
      )?.[1];
      if (!isPayload(call, "a2a_call")) throw new Error("No a2a_call");
      return String(call.metadata?.a2aThreadId ?? "");
    }
  });

  it("ignores an a2a_cancel for a call that already completed", async () => {
    const callee = registry.getAdapter("callee");
    if (!callee?.handleA2ACall) throw new Error("Missing callee adapter");
    vi.mocked(callee.handleA2ACall).mockImplementation(async function* () {
      yield { type: "text", content: "finished answer" };
      yield { type: "done", content: "" };
    });
    const controller = new AbortController();
    const { result, callId } = await startCall(controller.signal);
    await expect(result).resolves.toEqual({ ok: true, value: "finished answer" });
    await vi.waitFor(() => expect(executionAcksFromB(callId)).toEqual(["accepted", "done"]));
    const before = repliesFromB(callId);

    // The caller's signal still aborts later (e.g. the run stops). The router
    // no longer cancels a call that has already finished...
    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outboundA.mock.calls.filter(([, m]) => isPayload(m, "a2a_cancel"))).toHaveLength(0);
    // ...but an older peer still might, so a direct, explicit cancel for the
    // finished call id must be ignored on the receiving side.
    await expect(
      sendCancel(hubA, "user-a", callId, { correlationId: callId }),
    ).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Nothing was re-sent or rewritten, and the caller keeps its answer.
    expect(repliesFromB(callId)).toEqual(before);
    expect(responsesFromB(callId)[0]).toMatchObject({
      content: "finished answer",
      metadata: { error: false },
    });
    await expect(result).resolves.toEqual({ ok: true, value: "finished answer" });
    expect(routingErrors).toEqual([]);
  });

  it("ignores an a2a_cancel for an unknown call without throwing", async () => {
    await expect(
      sendCancel(hubA, "user-a", "no-such-call", { correlationId: "no-such-call" }),
    ).resolves.toBeUndefined();
    await expect(sendCancel(hubA, "user-a", undefined, undefined)).resolves.toBeUndefined();
    await expect(sendCancel(hubA, "user-a", "", {})).resolves.toBeUndefined();
    expect(outboundB).not.toHaveBeenCalled();
    expect(routingErrors).toEqual([]);
  });

  it("falls back to the content when correlationId is missing", async () => {
    const { result, callId } = await startCall();
    await adapterStarted.promise;

    await sendCancel(hubA, "user-a", callId, {});

    await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: { message: "Remote A2A call cancelled by peer" },
    });
    expect(routingErrors).toEqual([]);
  });

  it("lets a non-matching correlationId win over the content and leaves the call running", async () => {
    const { result, callId } = await startCall();
    await adapterStarted.promise;

    // correlationId takes precedence over content, so a wrong correlationId
    // does not cancel even when content names the running call.
    await expect(
      sendCancel(hubA, "user-a", callId, { correlationId: "some-other-call" }),
    ).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapterSignals[0]?.aborted).toBe(false);
    expect(responsesFromB(callId)).toHaveLength(0);

    // A proper cancel afterwards still works.
    await sendCancel(hubA, "user-a", callId, { correlationId: callId });
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(routingErrors).toEqual([]);
  });

  it("documents the current gap: a different trusted Hub can cancel another Hub's call", async () => {
    const { result, callId } = await startCall();
    await adapterStarted.promise;

    // Hub C is trusted by B but did not make this call. The receive path does
    // not check the cancel's sender against the call's caller.
    await sendCancel(hubC, "user-c", callId, { correlationId: callId });

    await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: { message: "Remote A2A call cancelled by peer" },
    });
    expect(routingErrors).toEqual([]);
  });

  it("aborts a call whose a2a_cancel arrives in the same Relay offline batch", async () => {
    // Hub B is offline: the Relay stores the call and the later cancel, then
    // replays both together when B reconnects.
    heldForB = [];
    const controller = new AbortController();
    const { result, callId } = await startCall(controller.signal);
    controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));
    await expect(result).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(heldForB).toHaveLength(2));
    const batch = heldForB;
    heldForB = undefined;

    relayB.deliverOffline(batch);

    // The cancel must reach the call even though both came in one batch.
    await adapterStarted.promise;
    await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true), { timeout: 1_000 });
    await vi.waitFor(() =>
      expect(responsesFromB(callId)[0]).toMatchObject({
        content: "Remote A2A call cancelled by peer",
        metadata: { error: true },
      }),
    );
    expect(routingErrors).toEqual([]);
  });

  describe("when the a2a_cancel arrives before its a2a_call", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Early cancels Hub B is still holding, keyed by call id. */
    function tombstonesOfB(): Map<string, unknown> {
      return (routerB as unknown as { cancelTombstones: Map<string, unknown> }).cancelTombstones;
    }

    /** Remote A2A calls Hub B's runtime currently has registered, keyed by call id. */
    function remoteCallsOfB(): Map<string, unknown> {
      return (runtime as unknown as { remoteA2ACalls: Map<string, unknown> }).remoteA2ACalls;
    }

    /** Deliver an a2a_call for `callId` straight to Hub B, as Hub A would put it on the wire. */
    async function sendCall(callId: string) {
      const envelope = await seal(hubA, hubB, {
        protocolVersion: 2,
        messageType: "a2a_call",
        conversationId: roomId,
        messageId: callId,
        content: "Please review",
        fromAgentId: "user",
        toAgentId: "callee",
        metadata: { targetAgentId: "callee", a2aThreadId: `thread-${callId}` },
        fromUserId: "user-a",
        fromUserName: "user-a",
      });
      await routerB.onEnvelope(envelope, relayB.relayClient);
    }

    it("does not run the call and reports it cancelled when the Relay replays the cancel first", async () => {
      heldForB = [];
      const controller = new AbortController();
      const { result, callId } = await startCall(controller.signal);
      controller.abort(new DOMException("Agent collaboration cancelled", "AbortError"));
      await expect(result).resolves.toMatchObject({ ok: false });
      await vi.waitFor(() => expect(heldForB).toHaveLength(2));
      const [call, cancel] = heldForB;
      heldForB = undefined;
      if (!call || !cancel) throw new Error("Expected the call and its cancel");

      // Out of order: the cancel is replayed ahead of the call it cancels.
      relayB.deliverOffline([cancel, call]);

      await vi.waitFor(() =>
        expect(responsesFromB(callId)[0]).toMatchObject({
          toHubId: hubA.publicKey,
          content: "Remote A2A call cancelled by peer",
          metadata: { correlationId: callId, error: true },
        }),
      );
      expect(executionAcksFromB(callId)).toEqual(["accepted", "error"]);
      // The callee never ran, and the early cancel was used up.
      expect(adapterSignals).toHaveLength(0);
      expect(tombstonesOfB().size).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(responsesFromB(callId)).toHaveLength(1);
      expect(routingErrors).toEqual([]);
    });

    it("refuses a call whose cancel lands between its accepted ack and its registration", async () => {
      const callId = crypto.randomUUID();
      // Hold Hub B's "accepted" ack for this call: the call has been accepted
      // but not yet handed to the runtime, the gap a concurrently dispatched
      // a2a_cancel can fall into.
      const ackGate = deferred();
      const ackReached = deferred();
      const ackTarget = routerB as unknown as {
        sendDeliveryAck(
          toHubId: string,
          payload: HubPayload,
          envelopeId: string,
          status: string,
        ): Promise<void>;
      };
      const sendDeliveryAck = ackTarget.sendDeliveryAck.bind(routerB);
      vi.spyOn(ackTarget, "sendDeliveryAck").mockImplementation(
        async (toHubId, payload, envelopeId, status) => {
          if (status === "accepted" && payload.messageId === callId) {
            ackReached.resolve();
            await ackGate.promise;
          }
          return sendDeliveryAck(toHubId, payload, envelopeId, status);
        },
      );

      const delivering = sendCall(callId);
      await ackReached.promise;
      expect(remoteCallsOfB().has(callId)).toBe(false);

      // The cancel finds no running call yet, so it is kept for the call.
      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      expect(tombstonesOfB().has(callId)).toBe(true);

      ackGate.resolve();
      await delivering;

      await vi.waitFor(() =>
        expect(responsesFromB(callId)[0]).toMatchObject({
          toHubId: hubA.publicKey,
          content: "Remote A2A call cancelled by peer",
          metadata: { correlationId: callId, error: true },
        }),
      );
      expect(executionAcksFromB(callId)).toEqual(["accepted", "error"]);
      // The callee never ran, nothing is left registered, and the cancel is used up.
      expect(adapterSignals).toHaveLength(0);
      expect(remoteCallsOfB().size).toBe(0);
      expect(tombstonesOfB().size).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(responsesFromB(callId)).toHaveLength(1);
      expect(adapterSignals).toHaveLength(0);
      expect(routingErrors).toEqual([]);
    });

    it("leaves no record and no timer behind when the call never comes", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const callId = crypto.randomUUID();

      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      expect(tombstonesOfB().has(callId)).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(CANCEL_TOMBSTONE_TTL_MS - 1);
      expect(tombstonesOfB().has(callId)).toBe(true);
      vi.advanceTimersByTime(1);
      expect(tombstonesOfB().size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(outboundB).not.toHaveBeenCalled();
      expect(routingErrors).toEqual([]);
    });

    it("runs the call normally once the early cancel has expired", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const callId = crypto.randomUUID();
      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      vi.advanceTimersByTime(CANCEL_TOMBSTONE_TTL_MS);
      expect(tombstonesOfB().size).toBe(0);

      await sendCall(callId);

      await adapterStarted.promise;
      expect(adapterSignals).toHaveLength(1);
      expect(adapterSignals[0]?.aborted).toBe(false);
      expect(responsesFromB(callId)).toHaveLength(0);
      // And a cancel now reaches the running call through the normal path.
      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
      expect(tombstonesOfB().size).toBe(0);
      expect(routingErrors).toEqual([]);
    });

    it("uses an early cancel only once", async () => {
      const callId = crypto.randomUUID();
      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      await sendCall(callId);
      await vi.waitFor(() => expect(responsesFromB(callId)).toHaveLength(1));
      expect(tombstonesOfB().size).toBe(0);

      // A second, distinct delivery of the same call id is not refused again.
      await sendCall(callId);
      await adapterStarted.promise;
      expect(adapterSignals).toHaveLength(1);
      await sendCancel(hubA, "user-a", callId, { correlationId: callId });
      await vi.waitFor(() => expect(responsesFromB(callId)).toHaveLength(2));
      expect(routingErrors).toEqual([]);
    });

    it("drops the oldest early cancel beyond the cap without leaking its timer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const remember = (
        routerB as unknown as { rememberCancelledCall(callId: string): void }
      ).rememberCancelledCall.bind(routerB);
      const ids = Array.from({ length: MAX_CANCEL_TOMBSTONES }, () => crypto.randomUUID());
      for (const id of ids) remember(id);
      expect(tombstonesOfB().size).toBe(MAX_CANCEL_TOMBSTONES);

      // One more, through the real receive path, pushes out the oldest.
      const newest = crypto.randomUUID();
      await sendCancel(hubA, "user-a", newest, { correlationId: newest });
      expect(tombstonesOfB().size).toBe(MAX_CANCEL_TOMBSTONES);
      expect(tombstonesOfB().has(ids[0] ?? "")).toBe(false);
      expect(tombstonesOfB().has(ids[1] ?? "")).toBe(true);
      expect(tombstonesOfB().has(newest)).toBe(true);
      expect(vi.getTimerCount()).toBe(MAX_CANCEL_TOMBSTONES);

      // The evicted id's call runs; the newest is still refused.
      await sendCall(newest);
      await vi.waitFor(() =>
        expect(responsesFromB(newest)[0]).toMatchObject({ metadata: { error: true } }),
      );
      expect(adapterSignals).toHaveLength(0);
      await sendCall(ids[0] ?? "");
      await adapterStarted.promise;
      expect(adapterSignals).toHaveLength(1);
      await sendCancel(hubA, "user-a", ids[0] ?? "", { correlationId: ids[0] });
      await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));

      // Everything left expires on schedule; nothing outlives the window.
      vi.advanceTimersByTime(CANCEL_TOMBSTONE_TTL_MS);
      expect(tombstonesOfB().size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(routingErrors).toEqual([]);
    });

    describe("across a Hub restart", () => {
      /** Hub B's router repository, with early cancels stored in the real database. */
      function persistingRepository(overrides: Partial<Repository> = {}): Repository {
        return Object.assign(Object.create(baseRouterRepository) as Repository, {
          listCancelTombstones: vi.fn(() => repository.listCancelTombstones()),
          rememberCancelTombstone: vi.fn((callId: string, expiresAt: number) =>
            repository.rememberCancelTombstone(callId, expiresAt),
          ),
          forgetCancelTombstone: vi.fn((callId: string) =>
            repository.forgetCancelTombstone(callId),
          ),
          ...overrides,
        });
      }

      function storedCallIds(): string[] {
        return repository.listCancelTombstones().map(({ callId }) => callId);
      }

      it("still refuses a call that arrives after a restart", async () => {
        restartB(persistingRepository());
        const callId = crypto.randomUUID();
        await sendCancel(hubA, "user-a", callId, { correlationId: callId });
        const [stored] = repository.listCancelTombstones();
        expect(stored?.callId).toBe(callId);
        expect(stored?.expiresAt).toBeGreaterThan(Date.now());
        expect(stored?.expiresAt).toBeLessThanOrEqual(Date.now() + CANCEL_TOMBSTONE_TTL_MS);

        // Hub B restarts between the cancel and its call.
        restartB(persistingRepository());
        expect(tombstonesOfB().has(callId)).toBe(true);
        await sendCall(callId);

        await vi.waitFor(() =>
          expect(responsesFromB(callId)[0]).toMatchObject({
            toHubId: hubA.publicKey,
            content: "Remote A2A call cancelled by peer",
            metadata: { correlationId: callId, error: true },
          }),
        );
        expect(executionAcksFromB(callId)).toEqual(["accepted", "error"]);
        expect(adapterSignals).toHaveLength(0);
        expect(tombstonesOfB().size).toBe(0);
        expect(storedCallIds()).toEqual([]);
        expect(routingErrors).toEqual([]);
      });

      it("does not reload a record that expired while the Hub was down, and deletes it", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        restartB(persistingRepository());
        const expired = crypto.randomUUID();
        await sendCancel(hubA, "user-a", expired, { correlationId: expired });
        const live = crypto.randomUUID();
        vi.setSystemTime(Date.now() + CANCEL_TOMBSTONE_TTL_MS / 2);
        await sendCancel(hubA, "user-a", live, { correlationId: live });
        expect(storedCallIds().sort()).toEqual([expired, live].sort());

        // Down past the first record's window, but not the second's.
        vi.setSystemTime(Date.now() + CANCEL_TOMBSTONE_TTL_MS / 2);
        restartB(persistingRepository());
        expect([...tombstonesOfB().keys()]).toEqual([live]);
        expect(storedCallIds()).toEqual([live]);
        vi.useRealTimers();

        // The expired call id is no longer refused.
        await sendCall(expired);
        await adapterStarted.promise;
        expect(adapterSignals).toHaveLength(1);
        expect(responsesFromB(expired)).toHaveLength(0);
        await sendCancel(hubA, "user-a", expired, { correlationId: expired });
        await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
        expect(routingErrors).toEqual([]);
      });

      it("expires a reloaded record on its original schedule", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        restartB(persistingRepository());
        const callId = crypto.randomUUID();
        await sendCancel(hubA, "user-a", callId, { correlationId: callId });
        vi.setSystemTime(Date.now() + 1_000);

        restartB(persistingRepository());
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(CANCEL_TOMBSTONE_TTL_MS - 1_001);
        expect(tombstonesOfB().has(callId)).toBe(true);
        vi.advanceTimersByTime(1);
        expect(tombstonesOfB().size).toBe(0);
        expect(storedCallIds()).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("does not refuse the call again after a restart once the record was used up", async () => {
        restartB(persistingRepository());
        const callId = crypto.randomUUID();
        await sendCancel(hubA, "user-a", callId, { correlationId: callId });
        await sendCall(callId);
        await vi.waitFor(() => expect(responsesFromB(callId)).toHaveLength(1));
        expect(storedCallIds()).toEqual([]);

        restartB(persistingRepository());
        expect(tombstonesOfB().size).toBe(0);
        await sendCall(callId);
        await adapterStarted.promise;
        expect(adapterSignals).toHaveLength(1);
        await sendCancel(hubA, "user-a", callId, { correlationId: callId });
        await vi.waitFor(() => expect(adapterSignals[0]?.aborted).toBe(true));
        expect(routingErrors).toEqual([]);
      });

      it("keeps only the newest records up to the cap on reload and deletes the rest", async () => {
        const now = Date.now();
        const ids = Array.from({ length: MAX_CANCEL_TOMBSTONES + 3 }, () => crypto.randomUUID());
        ids.forEach((id, index) => repository.rememberCancelTombstone(id, now + 60_000 + index));

        restartB(persistingRepository());

        expect(tombstonesOfB().size).toBe(MAX_CANCEL_TOMBSTONES);
        for (const id of ids.slice(0, 3)) expect(tombstonesOfB().has(id)).toBe(false);
        expect([...tombstonesOfB().keys()]).toEqual(ids.slice(3));
        expect(storedCallIds().sort()).toEqual(ids.slice(3).sort());
        // The oldest kept record is the next to go when another cancel arrives.
        const newest = crypto.randomUUID();
        await sendCancel(hubA, "user-a", newest, { correlationId: newest });
        expect(tombstonesOfB().has(ids[3] ?? "")).toBe(false);
        expect(storedCallIds()).not.toContain(ids[3]);
        expect(storedCallIds()).toContain(newest);
        expect(storedCallIds()).toHaveLength(MAX_CANCEL_TOMBSTONES);
      });

      it("still refuses the call when persisting the record fails, without throwing", async () => {
        const failing = () => {
          throw new Error("disk full");
        };
        restartB(
          persistingRepository({
            rememberCancelTombstone: vi.fn(failing),
            forgetCancelTombstone: vi.fn(failing),
          }),
        );
        const callId = crypto.randomUUID();
        await expect(
          sendCancel(hubA, "user-a", callId, { correlationId: callId }),
        ).resolves.toBeUndefined();
        expect(tombstonesOfB().has(callId)).toBe(true);

        await sendCall(callId);
        await vi.waitFor(() =>
          expect(responsesFromB(callId)[0]).toMatchObject({
            content: "Remote A2A call cancelled by peer",
            metadata: { error: true },
          }),
        );
        expect(adapterSignals).toHaveLength(0);
        expect(tombstonesOfB().size).toBe(0);
        expect(routingErrors).toEqual([]);
      });

      it("starts empty when loading the records fails", async () => {
        restartB(
          persistingRepository({
            listCancelTombstones: vi.fn(() => {
              throw new Error("database locked");
            }),
          }),
        );
        expect(tombstonesOfB().size).toBe(0);
      });

      it("keeps records in memory only for a repository without persistence", async () => {
        const callId = crypto.randomUUID();
        await sendCancel(hubA, "user-a", callId, { correlationId: callId });
        expect(tombstonesOfB().has(callId)).toBe(true);
        expect(storedCallIds()).toEqual([]);

        restartB();
        expect(tombstonesOfB().size).toBe(0);
      });
    });
  });
});

function isPayload(
  message: unknown,
  messageType: HubPayload["messageType"],
): message is Exclude<Parameters<HubMessageRouter["handleOutbound"]>[1], string> {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { messageType?: unknown }).messageType === messageType
  );
}
