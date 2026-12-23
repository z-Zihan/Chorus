import type { AppConfig, HubEnvelope, HubPayload, StreamChunk } from "@chorus/shared";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { AgentRegistry as AgentRegistryType } from "../agent/registry.js";
import { AgentRegistry } from "../agent/registry.js";
import { AgentRuntime } from "../agent/runtime.js";
import { createDatabase, type DatabaseContext } from "../db/index.js";
import { Repository } from "../db/repository.js";
import { EventHub } from "../ws/events.js";
import type { ConnectionManager } from "./connection-manager.js";
import { decryptPayload, generateHubKeypair } from "./crypto.js";
import type { DirectoryService } from "./directory.js";
import type { HubIdentity } from "./identity.js";
import { HubMessageRouter } from "./message-router.js";
import type { RelayClient } from "./relay-client.js";
import { TrustStore } from "./trust-store.js";

/**
 * The A2A permission a user sets on a cross-Hub Room must govern inbound calls
 * into that Room, end to end across two real HubMessageRouter instances:
 *
 *   Hub A (caller) ── a2a_call ──▶ Hub B (callee, real Repository + AgentRuntime)
 *
 * On the wire the call carries the Room's relay id, while Hub B stores the
 * Room as a local conversation with its own (different) id — exactly as the
 * create / accept-invitation routes do. Hub B's permission is set on that local
 * conversation id, the same way the UI's a2a-permission route sets it.
 */

const RELAY_ROOM_ID = "relay-room-7f3a";
const HUB_A_CONVERSATION_ID = "hub-a-local-conversation";

const config: AppConfig = {
  port: 0,
  dbPath: ":memory:",
  cors: { origin: [] },
  auth: { enabled: false, tokens: {} },
  history: { maxMessages: 20, maxTokens: 8_000 },
  agents: [
    { id: "callee", name: "Callee", type: "mock", visibility: "public", config: { delayMs: 0 } },
  ],
};

type Keypair = Awaited<ReturnType<typeof generateHubKeypair>>;

function identityOf(keys: Keypair): HubIdentity {
  return {
    hubId: keys.publicKey,
    getPublicKey: () => keys.publicKey,
    getSecretKey: async () => keys.secretKey,
  } as HubIdentity;
}

function relayStub(): RelayClient {
  return {
    onMessage: vi.fn(() => () => undefined),
    onOfflineMessages: vi.fn(() => () => undefined),
    onPresence: vi.fn(() => () => undefined),
    sendTransportReceipt: vi.fn(),
  } as unknown as RelayClient;
}

describe("HubMessageRouter applying the local Room permission to inbound a2a_call", () => {
  let database: DatabaseContext;
  let repository: Repository;
  let registry: AgentRegistry;
  let events: EventHub;
  let runtime: AgentRuntime;
  let localRoomId: string;
  let hubA: Keypair;
  let hubB: Keypair;
  let routerA: HubMessageRouter;
  let routerB: HubMessageRouter;
  let routingErrors: unknown[];
  let outboundB: MockInstance<HubMessageRouter["handleOutbound"]>;
  /** Decrypted a2a_call payloads as Hub B received them off the wire. */
  let callsOnWire: HubPayload[];
  let adapterCalls: number;
  let publishSpy: MockInstance<EventHub["publish"]>;

  beforeEach(async () => {
    [hubA, hubB] = await Promise.all([generateHubKeypair(), generateHubKeypair()]);
    routingErrors = [];
    callsOnWire = [];
    adapterCalls = 0;

    database = createDatabase(":memory:");
    repository = new Repository(database);
    await repository.getOrCreateLocalUser("Hub B User");
    registry = new AgentRegistry(repository);
    await registry.initialize(config.agents);
    events = new EventHub();
    publishSpy = vi.spyOn(events, "publish");
    runtime = new AgentRuntime(repository, registry, events, config);
    // Same call the Room create / accept routes make: a fresh local id, with
    // the Relay's Room id stored alongside.
    localRoomId = repository.createConversation(
      "Cross-Hub room",
      "cross_hub",
      ["callee"],
      RELAY_ROOM_ID,
    ).id;

    const callee = registry.getAdapter("callee");
    if (!callee) throw new Error("Missing callee adapter");
    vi.spyOn(callee, "handleA2ACall").mockImplementation(
      async function* (): AsyncGenerator<StreamChunk> {
        adapterCalls += 1;
        yield { type: "text", content: "callee executed" };
        yield { type: "done", content: "" };
      },
    );

    const routers = new Map<string, HubMessageRouter>();
    const relayA = relayStub();
    const relayB = relayStub();
    const transport = (): ConnectionManager =>
      ({
        getActivePath: vi.fn(() => "p2p"),
        sendEnvelope: vi.fn(async (toHubId: string, envelope: HubEnvelope) => {
          const target = routers.get(toHubId);
          if (!target) return false;
          if (toHubId === hubB.publicKey) {
            const payload = await decryptPayload<HubPayload>(
              envelope.ciphertext,
              envelope.nonce,
              envelope.from,
              hubB.secretKey,
            );
            if (payload.messageType === "a2a_call") callsOnWire.push(payload);
          }
          const relay = toHubId === hubB.publicKey ? relayB : relayA;
          void target.onEnvelope(envelope, relay).catch((error: unknown) => {
            routingErrors.push(error);
          });
          return true;
        }),
      }) as unknown as ConnectionManager;
    const routerRegistry = (peer: Keypair): AgentRegistryType =>
      ({
        getHubPublicKey: vi.fn((hubId: string) => (hubId === peer.publicKey ? hubId : undefined)),
        setHubPublicKey: vi.fn(),
        isHubInRoom: vi.fn(
          (roomId: string, hubId: string) => roomId === RELAY_ROOM_ID && hubId === peer.publicKey,
        ),
      }) as unknown as AgentRegistryType;
    // Hub A only needs to know its own local conversation is bound to the Room.
    const repositoryA = {
      getConversation: vi.fn((id: string) =>
        id === HUB_A_CONVERSATION_ID
          ? { id, type: "cross_hub", relayRoomId: RELAY_ROOM_ID }
          : undefined,
      ),
      listConversations: vi.fn(() => []),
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

    routerA = new HubMessageRouter(
      identityOf(hubA),
      routerRegistry(hubB),
      {} as AgentRuntime,
      relayA,
      transport(),
      { id: "user-a", name: "User A" },
      {} as DirectoryService,
      trustA,
      repositoryA,
    );
    routerB = new HubMessageRouter(
      identityOf(hubB),
      routerRegistry(hubA),
      runtime,
      relayB,
      transport(),
      { id: "user-b", name: "User B" },
      {} as DirectoryService,
      trustB,
      repository,
    );
    routers.set(hubA.publicKey, routerA);
    routers.set(hubB.publicKey, routerB);
    outboundB = vi.spyOn(routerB, "handleOutbound");
  });

  afterEach(() => {
    routerA.destroy();
    routerB.destroy();
    database.sqlite.close();
    vi.restoreAllMocks();
  });

  function call(threadId = `thread-${crypto.randomUUID()}`) {
    return routerA.callRemoteAgent(hubB.publicKey, "caller", "callee", "Please review", {
      conversationId: HUB_A_CONVERSATION_ID,
      history: [],
      a2aThreadId: threadId,
    });
  }

  function responseFromB() {
    return outboundB.mock.calls
      .map(([, message]) => message)
      .find(
        (message): message is Exclude<typeof message, string> =>
          typeof message !== "string" && message.messageType === "a2a_response",
      );
  }

  it("carries the Room's relay id on the wire, which differs from Hub B's local id", async () => {
    await expect(call()).resolves.toBe("callee executed");
    expect(localRoomId).not.toBe(RELAY_ROOM_ID);
    expect(callsOnWire.map((payload) => payload.conversationId)).toEqual([RELAY_ROOM_ID]);
    // A lookup keyed by the wire id finds nothing; only the relay id column matches.
    expect(repository.getConversation(RELAY_ROOM_ID)).toBeUndefined();
    expect(routingErrors).toEqual([]);
  });

  it("executes inbound calls when the local Room permission is auto (the default)", async () => {
    expect(runtime.getA2APermission(localRoomId)).toBe("auto");
    await expect(call()).resolves.toBe("callee executed");
    expect(adapterCalls).toBe(1);
    expect(routingErrors).toEqual([]);
  });

  it("refuses an inbound call when the local Room permission is deny", async () => {
    runtime.setA2APermission(localRoomId, "deny");

    await expect(call()).resolves.toBe("A2A 调用已被禁用");

    expect(adapterCalls).toBe(0);
    expect(responseFromB()?.content).toBe("A2A 调用已被禁用");
    expect(routingErrors).toEqual([]);
  });

  it("asks the local user to confirm an inbound call when the Room permission is confirm", async () => {
    runtime.setA2APermission(localRoomId, "confirm");
    const threadId = `thread-${crypto.randomUUID()}`;

    const result = call(threadId);

    // The confirmation card is published on the local Room, where the UI listens.
    await vi.waitFor(() =>
      expect(publishSpy).toHaveBeenCalledWith(
        localRoomId,
        expect.objectContaining({ type: "a2a_confirmation_required", threadId }),
      ),
    );
    expect(adapterCalls).toBe(0);

    expect(runtime.confirmA2A(threadId, true)).toBe(true);
    await expect(result).resolves.toBe("callee executed");
    expect(adapterCalls).toBe(1);
    expect(routingErrors).toEqual([]);
  });

  it("does not run an inbound call the local user rejects in confirm mode", async () => {
    runtime.setA2APermission(localRoomId, "confirm");
    const threadId = `thread-${crypto.randomUUID()}`;

    const result = call(threadId);
    await vi.waitFor(() =>
      expect(publishSpy).toHaveBeenCalledWith(
        localRoomId,
        expect.objectContaining({ type: "a2a_confirmation_required", threadId }),
      ),
    );
    expect(runtime.confirmA2A(threadId, false)).toBe(true);

    await expect(result).resolves.toBe("A2A 调用未获批准");
    expect(adapterCalls).toBe(0);
    expect(routingErrors).toEqual([]);
  });

  it("refuses the call without running it when the Room no longer resolves to a local conversation", async () => {
    // The Room passed the authorization gate but is gone by the time the call
    // is dispatched (e.g. left / archived concurrently).
    const list = repository.listConversations.bind(repository);
    let lookups = 0;
    vi.spyOn(repository, "listConversations").mockImplementation((filter) => {
      lookups += 1;
      return lookups === 1 ? list(filter) : [];
    });

    await expect(call()).rejects.toThrow("Cross-Hub Room is not available");

    expect(adapterCalls).toBe(0);
    expect(responseFromB()).toMatchObject({
      content: "Cross-Hub Room is not available",
      metadata: { error: true },
    });
    expect(routingErrors).toEqual([]);
  });
});
