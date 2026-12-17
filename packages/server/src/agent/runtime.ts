import { randomUUID } from "node:crypto";
import type {
  A2ACollaborationSettings,
  AppConfig,
  Message,
  MessageMetadata,
  MessageStatus,
  StreamChunk,
} from "@chorus/shared";
import { parseMentions, truncateHistory } from "@chorus/shared";
import {
  DEFAULT_A2A_CALL_TIMEOUT_MINUTES,
  DEFAULT_A2A_MAX_ROUNDS,
  MAX_A2A_CALL_TIMEOUT_MINUTES,
  MAX_A2A_MAX_ROUNDS,
  MIN_A2A_CALL_TIMEOUT_MINUTES,
  MIN_A2A_MAX_ROUNDS,
} from "@chorus/shared";
import type { Repository } from "../db/repository";
import type { EventHub } from "../ws/events";
import { messageFromError } from "./adapter";
import {
  A2ABus,
  type A2AAuthorizationRequest,
  type A2AAuthorizationResult,
  type A2ABlockReason,
} from "./a2a-bus";
import { AdapterMetrics, type AgentMetrics } from "./metrics";
import { A2APermissions, type A2APermissionMode } from "./permissions";
import { A2APreApprovals, type A2APreApproval } from "./pre-approvals";
import type { AgentRegistry } from "./registry";
import { logger } from "../utils/logger";
import type { HubMessageRouter } from "../hub/message-router";
import type { RelayClient } from "../hub/relay-client";
import { buildAgentHandoff } from "./handoff";
import {
  buildCollaborationStatus,
  type CollaborationCallRecord,
  type CollaborationCallState,
  type CollaborationRunState,
  type CollaborationStatus,
} from "./collaboration-status";

export {
  DEFAULT_A2A_MAX_ROUNDS,
  MIN_A2A_MAX_ROUNDS,
  MAX_A2A_MAX_ROUNDS,
  DEFAULT_A2A_CALL_TIMEOUT_MINUTES,
  MIN_A2A_CALL_TIMEOUT_MINUTES,
  MAX_A2A_CALL_TIMEOUT_MINUTES,
};
export const DEFAULT_A2A_TASK_TIMEOUT_MS = 20 * 60_000;
/**
 * `a2a_run_update` events are coalesced per conversation: the first change
 * opens a window and one snapshot is pushed when it closes, so a burst (a call
 * ending, the next round starting) becomes a single update. Run end flushes.
 */
export const A2A_RUN_UPDATE_THROTTLE_MS = 250;
/** Body of a reply the user (or its collaboration run) stopped before it produced text. */
const GENERATION_STOPPED_TEXT = "生成已停止";
/**
 * Marks a reply the user (or the run's stop) cut short. The stored body keeps
 * GENERATION_STOPPED_TEXT when nothing was generated; clients use this flag,
 * not the text, to show the notice in the UI language.
 */
const STOPPED_METADATA = { generationStopped: true } as const satisfies MessageMetadata;
const A2A_MAX_ROUNDS_SETTING = "a2a.maxRounds";
const A2A_CALL_TIMEOUT_MINUTES_SETTING = "a2a.callTimeoutMinutes";

interface CollaborationRun extends CollaborationRunState {
  objective: string;
  controller: AbortController;
  taskTimeout?: ReturnType<typeof setTimeout>;
  messageIds: Set<string>;
  timeoutNotified: boolean;
  /** Observation-only bookkeeping for the status snapshot; never read by execution. */
  calls: CollaborationCallRecord[];
  /** Observation-only: every mention hop of the run, in the order it was attempted. */
  hops: CollaborationHop[];
  /** The run-stop notices already written, kept so run end can extend them. */
  limitNotice?: Message;
  timeoutNotice?: Message;
}

/**
 * Observation-only hooks on one confirm-mode wait, keyed by the request's
 * threadId. Called after the gate has decided to wait and after it settled;
 * they never influence the decision.
 */
interface ConfirmationObserver {
  /** `expiresAt`: when the pending confirmation times out (the event's `expiresAt`). */
  onWait(threadId: string, since: number, expiresAt: number): void;
  onSettle(result: A2AAuthorizationResult): void;
}

export type UnansweredHopReason = "timeout" | "cancelled" | "blocked" | "round_limit" | "error";

/**
 * One mention forward from an Agent's reply to another Agent. `interrupted`
 * means the run was aborted before the target answered; whether that reads
 * as a timeout or a cancellation is only known once the run ends.
 */
interface CollaborationHop {
  fromAgentId: string;
  toAgentId: string;
  parentMessageId?: string;
  /** The collaboration round the forward consumed (set once forwarded). */
  round?: number;
  outcome:
    "pending" | "answered" | "interrupted" | Exclude<UnansweredHopReason, "timeout" | "cancelled">;
}

export interface UnansweredHop {
  fromAgentId: string;
  toAgentId: string;
  parentMessageId?: string;
  reason: UnansweredHopReason;
}

const UNANSWERED_HOP_REASON_TEXT: Record<UnansweredHopReason, string> = {
  timeout: "timed out",
  cancelled: "cancelled",
  blocked: "blocked by the A2A permission gate",
  round_limit: "round limit reached",
  error: "failed",
};

export class AgentRuntime {
  private readonly controllers = new Map<string, AbortController>();
  /** Inbound remote A2A calls by their original payload messageId (a2a_cancel targets). */
  private readonly remoteA2ACalls = new Map<string, AbortController>();
  private readonly a2aResults = new Map<string, string>();
  private readonly pendingA2AConfirmations = new Map<
    string,
    {
      resolve: (result: A2AAuthorizationResult) => void;
      timeout: ReturnType<typeof setTimeout>;
      signal?: AbortSignal;
      abort?: () => void;
    }
  >();
  /** Collaboration calls watching a confirm-mode wait, by A2A threadId. */
  private readonly confirmationObservers = new Map<string, ConfirmationObserver>();
  private readonly collaborationRuns = new Map<string, CollaborationRun>();
  private readonly collaborationRunByMessageId = new Map<string, string>();
  /** Pending coalesced `a2a_run_update` pushes, by conversation. */
  private readonly collaborationUpdateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly a2aBus: A2ABus;
  private readonly a2aPermissions: A2APermissions;
  /** Forwards the gate already approved, redeemable once by the bus's own gate check. */
  private readonly preApprovals = new A2APreApprovals();
  private readonly metrics = new AdapterMetrics();

  constructor(
    private readonly repository: Repository,
    private readonly registry: AgentRegistry,
    private readonly events: EventHub,
    private readonly config: AppConfig,
    relayClient?: RelayClient,
  ) {
    this.a2aPermissions = new A2APermissions(repository);
    this.a2aBus = new A2ABus(
      registry,
      undefined,
      relayClient,
      (request) => this.authorizeA2A(request),
      (update) =>
        events.publish(update.conversationId, {
          type: "hub_delivery_status",
          ...update,
        }),
    );
  }

  getA2APermission(conversationId: string): A2APermissionMode {
    return this.a2aPermissions.getPermission(conversationId);
  }

  setA2APermission(conversationId: string, mode: A2APermissionMode): void {
    this.a2aPermissions.setPermission(conversationId, mode);
  }

  getA2ACollaborationSettings(): A2ACollaborationSettings {
    const storedMaxRounds = Number(this.repository.getSetting(A2A_MAX_ROUNDS_SETTING));
    const storedCallTimeoutMinutes = Number(
      this.repository.getSetting(A2A_CALL_TIMEOUT_MINUTES_SETTING),
    );
    return {
      maxRounds:
        Number.isInteger(storedMaxRounds) &&
        storedMaxRounds >= MIN_A2A_MAX_ROUNDS &&
        storedMaxRounds <= MAX_A2A_MAX_ROUNDS
          ? storedMaxRounds
          : DEFAULT_A2A_MAX_ROUNDS,
      callTimeoutMinutes:
        Number.isInteger(storedCallTimeoutMinutes) &&
        storedCallTimeoutMinutes >= MIN_A2A_CALL_TIMEOUT_MINUTES &&
        storedCallTimeoutMinutes <= MAX_A2A_CALL_TIMEOUT_MINUTES
          ? storedCallTimeoutMinutes
          : DEFAULT_A2A_CALL_TIMEOUT_MINUTES,
    };
  }

  setA2ACollaborationSettings(
    settings: Partial<A2ACollaborationSettings>,
  ): A2ACollaborationSettings {
    if (
      settings.maxRounds !== undefined &&
      (!Number.isInteger(settings.maxRounds) ||
        settings.maxRounds < MIN_A2A_MAX_ROUNDS ||
        settings.maxRounds > MAX_A2A_MAX_ROUNDS)
    ) {
      throw new RangeError(
        `A2A max rounds must be an integer from ${MIN_A2A_MAX_ROUNDS} to ${MAX_A2A_MAX_ROUNDS}`,
      );
    }
    if (
      settings.callTimeoutMinutes !== undefined &&
      (!Number.isInteger(settings.callTimeoutMinutes) ||
        settings.callTimeoutMinutes < MIN_A2A_CALL_TIMEOUT_MINUTES ||
        settings.callTimeoutMinutes > MAX_A2A_CALL_TIMEOUT_MINUTES)
    ) {
      throw new RangeError(
        `A2A call timeout must be an integer from ${MIN_A2A_CALL_TIMEOUT_MINUTES} to ${MAX_A2A_CALL_TIMEOUT_MINUTES} minutes`,
      );
    }
    if (settings.maxRounds !== undefined) {
      this.repository.setSetting(A2A_MAX_ROUNDS_SETTING, String(settings.maxRounds));
    }
    if (settings.callTimeoutMinutes !== undefined) {
      this.repository.setSetting(
        A2A_CALL_TIMEOUT_MINUTES_SETTING,
        String(settings.callTimeoutMinutes),
      );
    }
    return this.getA2ACollaborationSettings();
  }

  confirmA2A(threadId: string, approved: boolean): boolean {
    const pending = this.pendingA2AConfirmations.get(threadId);
    if (!pending) return false;
    this.clearPendingA2AConfirmation(threadId, pending);
    pending.resolve(
      approved ? { approved } : { approved, error: "A2A 调用未获批准", reason: "rejected" },
    );
    return true;
  }

  setHubMessageRouter(router: HubMessageRouter): void {
    this.a2aBus.setHubMessageRouter(router);
  }

  async handleRemoteA2ACall(
    fromAgentId: string,
    toAgentId: string,
    message: string,
    context: Parameters<A2ABus["call"]>[3],
    callId?: string,
  ): Promise<string> {
    let output = "";
    // Track the inbound call so an a2a_cancel from the initiator can abort a
    // still-running local execution instead of letting it run to completion.
    const controller = new AbortController();
    if (callId) this.remoteA2ACalls.set(callId, controller);
    const signal = context.signal
      ? AbortSignal.any([context.signal, controller.signal])
      : controller.signal;
    try {
      for await (const chunk of this.a2aBus.call(fromAgentId, toAgentId, message, {
        ...context,
        signal,
      })) {
        if (["text", "task_step", "error"].includes(chunk.type)) output += chunk.content;
      }
      // A peer cancel that lands before execution (e.g. while this side waits
      // for its user to confirm) ends the bus call with an in-band refusal
      // chunk. Report it the same way as a cancel during execution — as a
      // failed call — rather than as an ordinary reply.
      if (controller.signal.aborted) throw controller.signal.reason;
      return output;
    } finally {
      if (callId) this.remoteA2ACalls.delete(callId);
    }
  }

  /** Abort an inbound remote A2A call identified by its original payload messageId. */
  cancelRemoteA2ACall(callId: string): boolean {
    const controller = this.remoteA2ACalls.get(callId);
    if (!controller) return false;
    controller.abort(new DOMException("Remote A2A call cancelled by peer", "AbortError"));
    return true;
  }

  async handleHubMessage(
    conversationId: string,
    content: string,
    targetAgentId?: string,
  ): Promise<string> {
    const previousIds = new Set(
      this.repository.listMessages(conversationId).map((message) => message.id),
    );
    await this.handleUserMessage(conversationId, content, [], targetAgentId);
    return this.repository
      .listMessages(conversationId)
      .filter((message) => !previousIds.has(message.id) && message.fromType === "agent")
      .map((message) => message.content)
      .filter(Boolean)
      .join("\n");
  }

  async handleUserMessage(
    conversationId: string,
    rawContent: string,
    explicitMentions: string[] = [],
    explicitAgentId?: string,
    clientMessageId?: string,
  ): Promise<void> {
    const conversation = this.repository.getConversation(conversationId);
    if (!conversation) throw new Error("Conversation not found");
    const content = rawContent.trim();
    if (!content || content.length > 32_000)
      throw new Error("Message must contain 1–32000 characters");

    const parsed = parseMentions(content, conversation.agentIds);
    const mentionedByName = parsed.mentionedAgentNames.flatMap((name) =>
      conversation.agentIds.filter((id) => {
        const agent = this.registry.get(id);
        return agent ? mentionKey(agent.name) === mentionKey(name) : false;
      }),
    );
    const mentions = [
      ...new Set([...explicitMentions, ...parsed.mentionedAgents, ...mentionedByName]),
    ].filter((id) => conversation.agentIds.includes(id));
    if (explicitAgentId && !conversation.agentIds.includes(explicitAgentId)) {
      const errorMessage = createMessage({
        conversationId,
        fromType: "agent",
        fromId: explicitAgentId,
        content: "该 Agent 未加入此会话，请重新选择后再发送。",
        status: "error",
      });
      this.repository.saveMessage(errorMessage);
      this.events.publish(conversationId, { type: "message", message: errorMessage });
      logger.warn({ conversationId, explicitAgentId }, "Agent not assigned to conversation");
      return;
    }
    // @mentions are A2A hints only — they do NOT determine routing.
    // Routing: explicitAgentId (from request) > first online agent (group) > first agent (DM)
    const routingAgentIds = explicitAgentId ? [explicitAgentId] : [];
    const firstOnlineAgentId = conversation.agentIds.find(
      (agentId) => this.registry.getStatus(agentId) === "online",
    );
    const targetAgentIds =
      conversation.type === "group"
        ? routingAgentIds.length > 0
          ? routingAgentIds.filter((agentId) => this.registry.getStatus(agentId) === "online")
          : firstOnlineAgentId
            ? [firstOnlineAgentId]
            : []
        : [explicitAgentId ?? conversation.agentIds[0]].filter((agentId): agentId is string =>
            Boolean(agentId),
          );
    if (conversation.type !== "group" && targetAgentIds.length === 0) {
      throw new Error("No Agent is assigned to this conversation");
    }
    logger.info(
      {
        conversationId,
        conversationType: conversation.type,
        explicitAgentId,
        mentions,
        targetAgentIds,
        agentStatuses: conversation.agentIds.map((id) => ({
          id,
          status: this.registry.getStatus(id),
        })),
      },
      "Message routing decision",
    );

    const userMessage = createMessage(
      {
        conversationId,
        fromType: "user",
        fromId: "user",
        toType: "agent",
        toId: targetAgentIds.length === 1 ? targetAgentIds[0] : undefined,
        content,
        status: "done",
      },
      clientMessageId,
    );
    // Idempotent retry: the same clientMessageId was already stored and routed —
    // re-running would execute the agent a second time.
    if (!this.repository.saveMessage(userMessage)) {
      logger.info(
        { conversationId, messageId: userMessage.id },
        "Duplicate client message ignored",
      );
      return;
    }
    this.events.publish(conversationId, { type: "message", message: userMessage });

    const a2aMode = conversation.a2aMode ?? "mention";
    const collaborationRun =
      conversation.agentIds.length > 1 && a2aMode !== "off"
        ? this.createCollaborationRun(conversationId, userMessage.id, content)
        : undefined;
    try {
      await Promise.all(
        targetAgentIds.map((agentId) =>
          this.routeMessageToAgent(conversationId, agentId, content, mentions, collaborationRun),
        ),
      );
    } finally {
      if (collaborationRun) this.finishCollaborationRun(collaborationRun);
    }
  }

  private async routeMessageToAgent(
    conversationId: string,
    agentId: string,
    content: string,
    mentionedAgents: string[],
    collaborationRun?: CollaborationRun,
    /** An approved forward's placeholder call, adopted as this reply's record. */
    pendingCall?: CollaborationCallRecord,
    /** The gate's approval of the forward that led here (remote targets only). */
    preApproval?: A2APreApproval,
  ): Promise<void> {
    const remoteHubId = this.registry.getRemoteAgentHub(agentId);
    if (remoteHubId) {
      await this.routeMessageToRemoteAgent(
        conversationId,
        agentId,
        content,
        collaborationRun,
        pendingCall,
        preApproval,
      );
      return;
    }
    const adapter = this.registry.getAdapter(agentId);
    if (!adapter || this.registry.getStatus(agentId) !== "online") {
      const errorMessage = createMessage({
        conversationId,
        fromType: "agent",
        fromId: agentId,
        content: "Agent 当前不可用，请检查配置后重试。",
        status: "error",
      });
      this.repository.saveMessage(errorMessage);
      this.events.publish(conversationId, { type: "message", message: errorMessage });
      logger.warn({ conversationId, agentId }, "Agent unavailable for message");
      return;
    }

    // Pre-flight: verify the CLI command actually exists before "thinking"
    if ("preflightCheck" in adapter && typeof adapter.preflightCheck === "function") {
      const preflight = await adapter.preflightCheck();
      if (!preflight.ok) {
        const errorMessage = createMessage({
          conversationId,
          fromType: "agent",
          fromId: agentId,
          content: `⚠️ ${preflight.detail ?? "Agent command not available."}`,
          status: "error",
        });
        this.repository.saveMessage(errorMessage);
        this.events.publish(conversationId, { type: "message", message: errorMessage });
        this.registry.setStatus(agentId, "error");
        logger.warn(
          { conversationId, agentId, detail: preflight.detail },
          "Agent preflight failed",
        );
        return;
      }
    }

    const reply = createMessage({
      conversationId,
      fromType: "agent",
      fromId: agentId,
      toType: "user",
      toId: "user",
      content: "",
      status: "thinking",
    });
    this.repository.saveMessage(reply);
    this.events.publish(conversationId, { type: "message", message: reply });
    if (collaborationRun) {
      this.trackCollaborationMessage(collaborationRun, reply.id);
      this.recordCollaborationCallStart(collaborationRun, reply.id, agentId, pendingCall);
    }
    await this.streamReply(reply, content, mentionedAgents, adapter, collaborationRun);
  }

  /**
   * Deliver a user message to an Agent hosted on a paired Hub via the A2A bus
   * (relay-encrypted RPC); the remote Hub executes and streams the reply back.
   * Inside a collaboration run the call is recorded and tracked like a local
   * reply: stopping the run (user cancel, task wall clock) aborts the call, and
   * cancelling this reply stops the whole run. The abort reaches the remote
   * Hub as an a2a_cancel sent by the HubMessageRouter.
   *
   * The bus asks the A2A permission gate for this call. When it continues a
   * mention forward the gate already approved, `preApproval` lets that check
   * accept the user's answer instead of asking a second time.
   */
  private async routeMessageToRemoteAgent(
    conversationId: string,
    agentId: string,
    content: string,
    collaborationRun?: CollaborationRun,
    pendingCall?: CollaborationCallRecord,
    preApproval?: A2APreApproval,
  ): Promise<void> {
    const reply = createMessage({
      conversationId,
      fromType: "agent",
      fromId: agentId,
      toType: "user",
      toId: "user",
      content: "",
      status: "thinking",
    });
    this.repository.saveMessage(reply);
    this.events.publish(conversationId, { type: "message", message: reply });
    this.events.publish(conversationId, {
      type: "typing",
      agentId,
      conversationId,
      isTyping: true,
    });
    let call: CollaborationCallRecord | undefined;
    if (collaborationRun) {
      this.trackCollaborationMessage(collaborationRun, reply.id);
      call = this.recordCollaborationCallStart(collaborationRun, reply.id, agentId, pendingCall);
    }
    const startedAt = Date.now();
    let output = "";
    // The bus reports some failures (relay down, gate refusal) as in-band
    // error chunks rather than a throw; the call record still reads them as
    // a failure even though the message keeps its existing "done" status.
    let receivedText = false;
    let receivedError = false;
    // Register a controller so runtime.cancel(messageId) actually aborts this
    // remote call (the previous unregistered signal could never be aborted),
    // and forward the user's configured call timeout — without it this path
    // always fell back to the 5-minute default.
    const controller = new AbortController();
    this.controllers.set(reply.id, controller);
    // Inside a collaboration run, the run's stop (user cancel or the task wall
    // clock) aborts this call too, with the run's reason. Linked through a
    // listener removed in `finally` rather than AbortSignal.any, so a run that
    // stops after this call settled never aborts it — the router sends
    // a2a_cancel to the remote Hub on abort and must not do so for a finished call.
    const runSignal = collaborationRun?.controller.signal;
    const abortWithRun = () => controller.abort(runSignal?.reason);
    if (runSignal?.aborted) abortWithRun();
    else runSignal?.addEventListener("abort", abortWithRun, { once: true });
    const { callTimeoutMinutes } = this.getA2ACollaborationSettings();
    // The bus asks the permission gate with this threadId (it would otherwise
    // generate an equivalent random one), so a confirm-mode wait on this call
    // shows on its record. Observation only.
    const a2aThreadId = randomUUID();
    const unobserve =
      collaborationRun && call
        ? this.observeConfirmation(
            a2aThreadId,
            this.callConfirmationObserver(collaborationRun, call),
          )
        : undefined;
    try {
      const history = this.repository.listMessages(conversationId);
      for await (const chunk of this.a2aBus.call(
        "user",
        agentId,
        content,
        {
          conversationId,
          history,
          signal: controller.signal,
          a2aCallTimeoutMs: callTimeoutMinutes * 60_000,
          a2aThreadId,
        },
        { preApproval },
      )) {
        if (collaborationRun) collaborationRun.lastActivityAt = Date.now();
        if (chunk.type === "text" || chunk.type === "task_step") {
          output += chunk.content;
          receivedText ||= chunk.content.length > 0;
          this.events.publish(conversationId, {
            type: "stream",
            messageId: reply.id,
            chunk: { type: "text", content: chunk.content },
          });
        } else if (chunk.type === "error") {
          output += (output ? "\n" : "") + chunk.content;
          receivedError = true;
        }
      }
      this.finish(reply, output, "done", [], startedAt, agentId);
      this.recordCollaborationCallEnd(
        collaborationRun,
        reply.id,
        receivedError ? (receivedText ? "partial" : "error") : "done",
      );
    } catch (error) {
      // Our own controller aborts only when this reply or its run is stopped
      // (user stop, task wall clock); word that like a stopped local reply
      // instead of surfacing the abort reason. Any other failure is a real
      // remote error and keeps its message.
      const stopped = controller.signal.aborted;
      const detail = stopped ? GENERATION_STOPPED_TEXT : messageFromError(error);
      if (stopped) {
        logger.warn(
          { conversationId, agentId, reason: "cancelled" },
          "Remote agent call cancelled",
        );
      } else {
        logger.error({ err: error, conversationId, agentId }, "Remote agent call failed");
      }
      this.finish(
        reply,
        output || detail,
        output ? "partial" : "error",
        [],
        startedAt,
        agentId,
        stopped ? STOPPED_METADATA : undefined,
      );
      const cancelled =
        controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError");
      this.recordCollaborationCallEnd(
        collaborationRun,
        reply.id,
        cancelled ? "cancelled" : output ? "partial" : "error",
      );
    } finally {
      unobserve?.();
      runSignal?.removeEventListener("abort", abortWithRun);
      this.controllers.delete(reply.id);
      this.events.publish(conversationId, {
        type: "typing",
        agentId,
        conversationId,
        isTyping: false,
      });
    }
  }

  private async routeAgentMessage(
    conversationId: string,
    fromAgentId: string,
    toAgentId: string,
    content: string,
    parentMessageId?: string,
    collaborationRun?: CollaborationRun,
  ): Promise<void> {
    const conversation = this.repository.getConversation(conversationId);
    if (
      !conversation ||
      fromAgentId === toAgentId ||
      !conversation.agentIds.includes(fromAgentId) ||
      !conversation.agentIds.includes(toAgentId)
    ) {
      logger.warn(
        { conversationId, fromAgentId, toAgentId },
        "Ignored invalid agent message route",
      );
      return;
    }

    const hop = collaborationRun
      ? this.recordCollaborationHop(collaborationRun, fromAgentId, toAgentId, parentMessageId)
      : undefined;
    if (collaborationRun && collaborationRun.controller.signal.aborted) {
      if (hop) hop.outcome = "interrupted";
      return;
    }

    // The conversation's A2A permission gate applies to mention forwarding too:
    // previously only A2A_CALL (via the bus) checked it, so `deny`/`confirm`
    // were silently ignored on the default mention path. Checked before the
    // round accounting so a denied hop does not consume collaboration budget.
    const threadId = randomUUID();
    // While a confirm-mode wait is pending the target has no reply message
    // yet, so the run shows a placeholder call for it (observation only).
    let pendingCall: CollaborationCallRecord | undefined;
    const unobserve = collaborationRun
      ? this.observeConfirmation(threadId, {
          onWait: (waitThreadId, since, expiresAt) => {
            pendingCall = this.recordCollaborationCallAwaiting(
              collaborationRun,
              toAgentId,
              waitThreadId,
              since,
              expiresAt,
            );
          },
          onSettle: (result) => {
            if (!pendingCall) return;
            if (result.approved)
              this.recordCollaborationCallConfirmed(collaborationRun, pendingCall);
            else this.discardCollaborationCall(collaborationRun, pendingCall);
          },
        })
      : undefined;
    let authorization: A2AAuthorizationResult;
    try {
      authorization = await this.authorizeA2A({
        conversationId,
        threadId,
        fromAgentId,
        toAgentId,
        message: content,
        signal: collaborationRun?.controller.signal,
      });
    } finally {
      unobserve?.();
    }
    // The user (or the policy) just approved this forward. If the target is on
    // another Hub, the bus asks the same gate again for the same hop; this
    // single-use, target-scoped token lets that check accept this answer. It
    // never leaves the server and is revoked once this forward ends.
    const preApproval = authorization.approved
      ? this.preApprovals.issue({ conversationId, toAgentId })
      : undefined;
    try {
      await this.forwardApprovedAgentMessage(
        conversationId,
        fromAgentId,
        toAgentId,
        content,
        authorization,
        parentMessageId,
        collaborationRun,
        hop,
        pendingCall,
        preApproval,
      );
    } finally {
      if (preApproval) this.preApprovals.revoke(preApproval);
      // An approved placeholder the target never adopted (round limit,
      // unavailable target, failed preflight) is not a call: drop it so the
      // run reads as it did before the wait was observable.
      if (collaborationRun && pendingCall && pendingCall.messageId === threadId) {
        this.discardCollaborationCall(collaborationRun, pendingCall);
      }
    }
  }

  private async forwardApprovedAgentMessage(
    conversationId: string,
    fromAgentId: string,
    toAgentId: string,
    content: string,
    authorization: A2AAuthorizationResult,
    parentMessageId: string | undefined,
    collaborationRun: CollaborationRun | undefined,
    hop: CollaborationHop | undefined,
    pendingCall: CollaborationCallRecord | undefined,
    preApproval: A2APreApproval | undefined,
  ): Promise<void> {
    if (!authorization.approved) {
      logger.info(
        { conversationId, fromAgentId, toAgentId, reason: authorization.error },
        "Blocked agent mention forwarding by A2A permission",
      );
      // Surface the dropped hop in the conversation; a user-initiated stop is
      // already visible, so only policy outcomes get a notice.
      if (authorization.reason !== "cancelled" && !collaborationRun?.controller.signal.aborted) {
        if (hop) hop.outcome = "blocked";
        this.publishBlockedAgentRoute(
          conversationId,
          fromAgentId,
          toAgentId,
          authorization.reason ?? "denied",
          parentMessageId,
          collaborationRun,
        );
      } else if (hop) {
        hop.outcome = "interrupted";
      }
      return;
    }

    if (collaborationRun) {
      if (collaborationRun.roundsUsed >= collaborationRun.maxRounds) {
        if (hop) hop.outcome = "round_limit";
        this.publishCollaborationLimit(collaborationRun);
        return;
      }
      collaborationRun.roundsUsed += 1;
      if (hop) hop.round = collaborationRun.roundsUsed;
    }

    const agentMessage = createMessage({
      conversationId,
      fromType: "agent",
      fromId: fromAgentId,
      toType: "agent",
      toId: toAgentId,
      content,
      status: "done",
      parentId: parentMessageId,
      metadata: collaborationRun
        ? {
            a2aRunId: collaborationRun.id,
            a2aRound: collaborationRun.roundsUsed,
            a2aMaxRounds: collaborationRun.maxRounds,
          }
        : undefined,
    });
    this.repository.saveMessage(agentMessage);
    this.events.publish(conversationId, { type: "message", message: agentMessage });

    const routedContent = collaborationRun
      ? buildAgentHandoff({
          objective: collaborationRun.objective,
          request: content,
          fromAgent: this.registry.get(fromAgentId)?.name ?? fromAgentId,
          toAgent: this.registry.get(toAgentId)?.name ?? toAgentId,
          history: this.repository.listMessages(conversationId),
          round: collaborationRun.roundsUsed,
          maxRounds: collaborationRun.maxRounds,
        })
      : content;
    await this.routeMessageToAgent(
      conversationId,
      toAgentId,
      routedContent,
      [],
      collaborationRun,
      pendingCall,
      preApproval,
    );
    if (collaborationRun && hop) this.resolveForwardedHop(collaborationRun, hop);
  }

  cancel(messageId: string): void {
    const collaborationRunId = this.collaborationRunByMessageId.get(messageId);
    const collaborationRun = collaborationRunId
      ? this.collaborationRuns.get(collaborationRunId)
      : undefined;
    if (collaborationRun && !collaborationRun.controller.signal.aborted) {
      collaborationRun.stopReason ??= "cancelled";
      this.scheduleCollaborationUpdate(collaborationRun.conversationId);
    }
    collaborationRun?.controller.abort(
      new DOMException("Agent collaboration cancelled", "AbortError"),
    );
    const controller = this.controllers.get(messageId);
    if (controller) controller.abort();
    else this.a2aBus.cancel(messageId);
  }

  /** Read-only snapshot of this conversation's in-flight collaboration runs. */
  getCollaborationStatus(conversationId: string, now = Date.now()): CollaborationStatus {
    return buildCollaborationStatus(conversationId, this.collaborationRuns.values(), now);
  }

  getMetrics(): Record<string, AgentMetrics>;
  getMetrics(agentId: string): AgentMetrics;
  getMetrics(agentId?: string): AgentMetrics | Record<string, AgentMetrics> {
    return agentId ? this.metrics.getMetrics(agentId) : this.metrics.getAllMetrics();
  }

  private async streamReply(
    reply: Message,
    content: string,
    mentionedAgents: string[],
    adapter: NonNullable<ReturnType<AgentRegistry["getAdapter"]>>,
    collaborationRun?: CollaborationRun,
  ): Promise<void> {
    const controller = new AbortController();
    const signal = collaborationRun
      ? AbortSignal.any([controller.signal, collaborationRun.controller.signal])
      : controller.signal;
    const chunks: StreamChunk[] = [];
    let output = "";
    let agentMessagesToRoute: Array<{ agentId: string; content: string }> = [];
    const startedAt = Date.now();
    this.controllers.set(reply.id, controller);
    this.registry.setStatus(adapter.id, "busy");
    logger.info(
      { agentId: adapter.id, conversationId: reply.conversationId },
      "Agent invocation started",
    );
    this.events.publish(reply.conversationId, {
      type: "typing",
      agentId: adapter.id,
      conversationId: reply.conversationId,
      isTyping: true,
    });

    try {
      const history = truncateHistory(
        this.repository.listMessages(reply.conversationId).filter((item) => item.id !== reply.id),
        this.config.history,
      );
      const conversation = this.repository.getConversation(reply.conversationId);
      const a2aMode = conversation?.a2aMode ?? "mention";
      const availableAgentIds = conversation?.agentIds ?? [adapter.id];
      const otherAgentIds = availableAgentIds.filter((id) => id !== adapter.id);
      const adapterAvailableAgentIds = a2aMode === "off" ? [adapter.id] : availableAgentIds;
      let augmentedContent = content;
      if (a2aMode === "mention" && conversation?.type === "group" && otherAgentIds.length > 0) {
        const agentNames = otherAgentIds.map((id) => this.registry.get(id)?.name ?? id);
        augmentedContent = `${content}\n\n--- System: You are in a group chat with: [${agentNames.join(", ")}]. To address another Agent, include the plain text "@Name" in your reply; the workspace routes it automatically. Do not use any built-in agent, subagent, or delegation tooling for this. Mention another Agent only when a concrete unresolved subtask requires that Agent. The mention must include useful context, the specific question, and the expected deliverable. Never mention an Agent for greetings, thanks, acknowledgements, or open-ended conversation. If the objective is complete, answer the user directly without another mention.`;
      }
      for await (const chunk of adapter.handleMessage(augmentedContent, {
        conversationId: reply.conversationId,
        history,
        a2aMode,
        mentionedAgents: a2aMode === "off" ? [] : mentionedAgents,
        availableAgentIds: adapterAvailableAgentIds,
        agentNames: Object.fromEntries(
          availableAgentIds.flatMap((id) => {
            const agent = this.registry.get(id);
            return agent ? [[id, agent.name] as const] : [];
          }),
        ),
        a2aBus: a2aMode === "off" ? undefined : this.a2aBus,
        callStack: [adapter.id],
        maxA2ARounds: collaborationRun?.maxRounds ?? this.getA2ACollaborationSettings().maxRounds,
        a2aCallTimeoutMs:
          collaborationRun?.callTimeoutMs ??
          this.getA2ACollaborationSettings().callTimeoutMinutes * 60_000,
        parentMessageId: reply.id,
        signal,
      })) {
        chunks.push(chunk);
        if (collaborationRun) collaborationRun.lastActivityAt = Date.now();
        if (chunk.type === "text" && !chunk.threadId) output += chunk.content;
        this.events.publish(reply.conversationId, { type: "stream", messageId: reply.id, chunk });
        this.publishA2A(reply.conversationId, reply.id, adapter.id, content, chunk);
      }
      this.finish(reply, output, "done", chunks, startedAt, adapter.id);
      this.recordCollaborationCallEnd(collaborationRun, reply.id, "done");
      this.metrics.recordInvocation(adapter.id, Date.now() - startedAt, true);
      if (a2aMode === "mention" && conversation?.type === "group") {
        agentMessagesToRoute = findAgentMessages(
          output,
          otherAgentIds.map((id) => ({ id, name: this.registry.get(id)?.name ?? id })),
        );
      }
    } catch (error) {
      const cancelled =
        signal.aborted || (error instanceof DOMException && error.name === "AbortError");
      const status: MessageStatus = output ? "partial" : "error";
      const detail = cancelled ? GENERATION_STOPPED_TEXT : messageFromError(error);
      if (!cancelled) {
        logger.error(
          {
            err: error,
            agentId: adapter.id,
            conversationId: reply.conversationId,
            errorMessage: detail,
          },
          "Agent invocation failed",
        );
      } else {
        logger.warn(
          { agentId: adapter.id, conversationId: reply.conversationId, reason: "cancelled" },
          "Agent invocation cancelled",
        );
      }
      const errorChunk: StreamChunk = { type: "error", content: detail };
      chunks.push(errorChunk);
      this.events.publish(reply.conversationId, {
        type: "stream",
        messageId: reply.id,
        chunk: errorChunk,
      });
      this.finish(
        reply,
        output || detail,
        status,
        chunks,
        startedAt,
        adapter.id,
        cancelled ? STOPPED_METADATA : undefined,
      );
      this.recordCollaborationCallEnd(
        collaborationRun,
        reply.id,
        cancelled ? "cancelled" : output ? "partial" : "error",
      );
      this.metrics.recordInvocation(adapter.id, Date.now() - startedAt, false);
    } finally {
      this.controllers.delete(reply.id);
      this.events.publish(reply.conversationId, {
        type: "typing",
        agentId: adapter.id,
        conversationId: reply.conversationId,
        isTyping: false,
      });
    }

    if (collaborationRun?.controller.signal.aborted) {
      // The reply finished but the run stopped before its mentions were
      // forwarded: those requests never reach their targets.
      for (const agentMessage of agentMessagesToRoute) {
        this.recordCollaborationHop(
          collaborationRun,
          adapter.id,
          agentMessage.agentId,
          reply.id,
        ).outcome = "interrupted";
      }
      return;
    }
    for (const agentMessage of agentMessagesToRoute) {
      await this.routeAgentMessage(
        reply.conversationId,
        adapter.id,
        agentMessage.agentId,
        agentMessage.content,
        reply.id,
        collaborationRun,
      );
    }
  }

  private createCollaborationRun(
    conversationId: string,
    rootMessageId: string,
    objective: string,
  ): CollaborationRun {
    const settings = this.getA2ACollaborationSettings();
    const controller = new AbortController();
    const callTimeoutMs = settings.callTimeoutMinutes * 60_000;
    const taskTimeoutMs = Math.max(DEFAULT_A2A_TASK_TIMEOUT_MS, callTimeoutMs);
    const startedAt = Date.now();
    const run: CollaborationRun = {
      id: randomUUID(),
      conversationId,
      rootMessageId,
      startedAt,
      lastActivityAt: startedAt,
      calls: [],
      hops: [],
      objective,
      maxRounds: settings.maxRounds,
      callTimeoutMs,
      taskTimeoutMs,
      roundsUsed: 0,
      controller,
      messageIds: new Set(),
      limitNotified: false,
      timeoutNotified: false,
    };
    run.taskTimeout = setTimeout(() => {
      if (!controller.signal.aborted) {
        run.stopReason ??= "task_timeout";
        this.scheduleCollaborationUpdate(run.conversationId);
      }
      this.publishCollaborationTimeout(run);
      controller.abort(new DOMException("Agent collaboration task timed out", "TimeoutError"));
    }, taskTimeoutMs);
    run.taskTimeout.unref?.();
    this.collaborationRuns.set(run.id, run);
    this.trackCollaborationMessage(run, rootMessageId);
    this.scheduleCollaborationUpdate(conversationId);
    return run;
  }

  private trackCollaborationMessage(run: CollaborationRun, messageId: string): void {
    run.messageIds.add(messageId);
    this.collaborationRunByMessageId.set(messageId, run.id);
  }

  private recordCollaborationCallStart(
    run: CollaborationRun,
    messageId: string,
    agentId: string,
    pendingCall?: CollaborationCallRecord,
  ): CollaborationCallRecord {
    const startedAt = Date.now();
    const fields = {
      messageId,
      agentId,
      round: run.roundsUsed,
      state: "running" as const,
      startedAt,
    };
    let call: CollaborationCallRecord;
    if (pendingCall && run.calls.includes(pendingCall)) {
      // The approved forward's placeholder becomes this reply's record.
      call = Object.assign(pendingCall, fields);
      delete call.awaitingConfirmation;
    } else {
      call = { ...fields };
      run.calls.push(call);
    }
    run.lastActivityAt = startedAt;
    this.scheduleCollaborationUpdate(run.conversationId);
    return call;
  }

  /**
   * A mention forward is waiting for the user's confirmation: show the target
   * as a call in `awaiting_confirmation`. There is no reply message yet, so the
   * placeholder's messageId is the confirmation threadId until it is adopted.
   */
  private recordCollaborationCallAwaiting(
    run: CollaborationRun,
    agentId: string,
    threadId: string,
    since: number,
    expiresAt: number,
  ): CollaborationCallRecord {
    const call: CollaborationCallRecord = {
      messageId: threadId,
      agentId,
      // The round this forward would consume; set for real when adopted.
      round: run.roundsUsed + 1,
      state: "awaiting_confirmation",
      startedAt: since,
      awaitingConfirmation: { threadId, since, expiresAt },
    };
    run.calls.push(call);
    run.lastActivityAt = since;
    this.scheduleCollaborationUpdate(run.conversationId);
    return call;
  }

  /** The user approved the wait: the call is running again. */
  private recordCollaborationCallConfirmed(
    run: CollaborationRun,
    call: CollaborationCallRecord,
  ): void {
    if (call.state !== "awaiting_confirmation") return;
    call.state = "running";
    delete call.awaitingConfirmation;
    run.lastActivityAt = Date.now();
    this.scheduleCollaborationUpdate(run.conversationId);
  }

  /** Drop a placeholder call that never became an invocation. */
  private discardCollaborationCall(run: CollaborationRun, call: CollaborationCallRecord): void {
    const index = run.calls.indexOf(call);
    if (index < 0) return;
    run.calls.splice(index, 1);
    this.scheduleCollaborationUpdate(run.conversationId);
  }

  /**
   * Confirmation hooks for a call that already has a record (a remote-hub
   * call asks the gate after it started): mark the wait, and on any outcome
   * return to `running` so the call ends through its existing path.
   */
  private callConfirmationObserver(
    run: CollaborationRun,
    call: CollaborationCallRecord,
  ): ConfirmationObserver {
    return {
      onWait: (threadId, since, expiresAt) => {
        if (call.state !== "running") return;
        call.state = "awaiting_confirmation";
        call.awaitingConfirmation = { threadId, since, expiresAt };
        run.lastActivityAt = since;
        this.scheduleCollaborationUpdate(run.conversationId);
      },
      onSettle: () => this.recordCollaborationCallConfirmed(run, call),
    };
  }

  private recordCollaborationCallEnd(
    run: CollaborationRun | undefined,
    messageId: string,
    state: Exclude<CollaborationCallState, "running" | "awaiting_confirmation">,
  ): void {
    const call = run?.calls.find((item) => item.messageId === messageId);
    if (!run || !call) return;
    call.state = state;
    delete call.awaitingConfirmation;
    call.endedAt = Date.now();
    run.lastActivityAt = call.endedAt;
    this.scheduleCollaborationUpdate(run.conversationId);
  }

  private recordCollaborationHop(
    run: CollaborationRun,
    fromAgentId: string,
    toAgentId: string,
    parentMessageId?: string,
  ): CollaborationHop {
    const hop: CollaborationHop = { fromAgentId, toAgentId, parentMessageId, outcome: "pending" };
    run.hops.push(hop);
    return hop;
  }

  /** Read the forwarded hop's outcome off the target's call record. */
  private resolveForwardedHop(run: CollaborationRun, hop: CollaborationHop): void {
    const call = run.calls.find(
      (item) => item.round === hop.round && item.agentId === hop.toAgentId,
    );
    if (!call) {
      // No invocation was recorded: the target was unavailable or failed its preflight.
      hop.outcome = "error";
      return;
    }
    if (call.state === "done") hop.outcome = "answered";
    else if (call.state === "cancelled") hop.outcome = "interrupted";
    else if (call.state !== "running" && call.state !== "awaiting_confirmation") {
      hop.outcome = "error";
    }
  }

  private unansweredHops(run: CollaborationRun): UnansweredHop[] {
    const interruptedReason: UnansweredHopReason =
      run.stopReason === "task_timeout" ? "timeout" : "cancelled";
    return run.hops.flatMap((hop): UnansweredHop[] => {
      if (hop.outcome === "answered") return [];
      // A hop left "pending" means its routing threw before an outcome was read.
      const reason: UnansweredHopReason =
        hop.outcome === "interrupted" ||
        (hop.outcome === "pending" && run.controller.signal.aborted)
          ? interruptedReason
          : hop.outcome === "pending"
            ? "error"
            : hop.outcome;
      return [
        {
          fromAgentId: hop.fromAgentId,
          toAgentId: hop.toAgentId,
          ...(hop.parentMessageId ? { parentMessageId: hop.parentMessageId } : {}),
          reason,
        },
      ];
    });
  }

  /**
   * When a run ends at the round limit, the task wall clock, or with a hop the
   * permission gate refused, tell the initiating Agent's thread which of its
   * requests never got an answer. The timeout / round-limit notice already
   * says the run stopped, so the list is attached to it instead of adding a
   * second notice; only a run stopped by the gate alone gets a new one. A
   * user-cancelled run writes nothing: the user stopped it and sees that.
   */
  private publishUnansweredHops(run: CollaborationRun): void {
    if (run.stopReason === "cancelled") return;
    const hops = this.unansweredHops(run);
    if (hops.length === 0) return;
    const carrier = run.timeoutNotice ?? run.limitNotice;
    if (!carrier && !hops.some((hop) => hop.reason === "blocked")) return;

    const name = (agentId: string) => this.registry.get(agentId)?.name ?? agentId;
    const list = hops
      .map(
        (hop) =>
          `${name(hop.toAgentId)} (asked by ${name(hop.fromAgentId)}): ${UNANSWERED_HOP_REASON_TEXT[hop.reason]}`,
      )
      .join("; ");
    const parentId = hops.find((hop) => hop.parentMessageId)?.parentMessageId;

    if (carrier) {
      const content = `${carrier.content} Unanswered requests: ${list}.`;
      const metadata = { ...carrier.metadata, a2aUnansweredHops: hops };
      this.repository.updateMessage(carrier.id, content, carrier.status, metadata, parentId);
      this.events.publish(run.conversationId, {
        type: "message",
        message: { ...carrier, content, metadata, ...(parentId ? { parentId } : {}) },
      });
      return;
    }
    const notice = createMessage({
      conversationId: run.conversationId,
      fromType: "agent",
      fromId: "chorus-system",
      content: `[system] Automatic collaboration ended with unanswered requests: ${list}.`,
      status: "done",
      parentId,
      metadata: {
        systemNotice: "a2a_unanswered_hops",
        a2aRunId: run.id,
        a2aUnansweredHops: hops,
      },
    });
    this.repository.saveMessage(notice);
    this.events.publish(run.conversationId, { type: "message", message: notice });
  }

  private finishCollaborationRun(run: CollaborationRun): void {
    run.endedAt = Date.now();
    if (run.taskTimeout) clearTimeout(run.taskTimeout);
    this.collaborationRuns.delete(run.id);
    for (const messageId of run.messageIds) this.collaborationRunByMessageId.delete(messageId);
    // Observation only: a failed notice must never break run teardown.
    try {
      this.publishUnansweredHops(run);
    } catch (error) {
      logger.warn(
        { err: error, conversationId: run.conversationId, runId: run.id },
        "Failed to publish unanswered collaboration hops",
      );
    }
    // Always push the post-run status right away (not throttled): it is what
    // lets clients hide the run, so it must never be lost to coalescing.
    this.flushCollaborationUpdate(run.conversationId);
  }

  /**
   * Coalesce a meaningful collaboration change (never stream chunks) into a
   * single `a2a_run_update` push for the conversation.
   */
  private scheduleCollaborationUpdate(conversationId: string): void {
    if (this.collaborationUpdateTimers.has(conversationId)) return;
    const timer = setTimeout(() => {
      this.collaborationUpdateTimers.delete(conversationId);
      this.publishCollaborationUpdate(conversationId);
    }, A2A_RUN_UPDATE_THROTTLE_MS);
    timer.unref?.();
    this.collaborationUpdateTimers.set(conversationId, timer);
  }

  private flushCollaborationUpdate(conversationId: string): void {
    const timer = this.collaborationUpdateTimers.get(conversationId);
    if (timer) {
      clearTimeout(timer);
      this.collaborationUpdateTimers.delete(conversationId);
    }
    this.publishCollaborationUpdate(conversationId);
  }

  /** Observation only: a failed push is logged and never affects the run. */
  private publishCollaborationUpdate(conversationId: string): void {
    try {
      this.events.publish(conversationId, {
        type: "a2a_run_update",
        conversationId,
        status: this.getCollaborationStatus(conversationId),
      });
    } catch (error) {
      logger.warn({ err: error, conversationId }, "Failed to publish collaboration run update");
    }
  }

  private publishCollaborationLimit(run: CollaborationRun): void {
    if (run.limitNotified) return;
    run.limitNotified = true;
    this.scheduleCollaborationUpdate(run.conversationId);
    const notice = createMessage({
      conversationId: run.conversationId,
      fromType: "agent",
      fromId: "chorus-system",
      content: `[system] Automatic collaboration stopped at the ${run.maxRounds}-round limit.`,
      status: "done",
      metadata: {
        systemNotice: "a2a_round_limit",
        a2aRunId: run.id,
        a2aRound: run.roundsUsed,
        a2aMaxRounds: run.maxRounds,
      },
    });
    this.repository.saveMessage(notice);
    run.limitNotice = notice;
    this.events.publish(run.conversationId, { type: "message", message: notice });
    logger.warn(
      {
        conversationId: run.conversationId,
        runId: run.id,
        roundsUsed: run.roundsUsed,
        maxRounds: run.maxRounds,
      },
      "Agent collaboration reached the round limit",
    );
  }

  /**
   * A mention hop the A2A permission gate refused used to vanish without a
   * trace: the sender's "@Name ..." stayed in the transcript and the target
   * never answered. Record why, like the round-limit and timeout notices.
   */
  private publishBlockedAgentRoute(
    conversationId: string,
    fromAgentId: string,
    toAgentId: string,
    reason: Exclude<A2ABlockReason, "cancelled">,
    parentMessageId?: string,
    run?: CollaborationRun,
  ): void {
    const fromName = this.registry.get(fromAgentId)?.name ?? fromAgentId;
    const toName = this.registry.get(toAgentId)?.name ?? toAgentId;
    const why =
      reason === "rejected"
        ? "the forward was not approved"
        : reason === "expired"
          ? "the approval request expired"
          : "agent-to-agent messaging is disabled for this conversation";
    const notice = createMessage({
      conversationId,
      fromType: "agent",
      fromId: "chorus-system",
      content: `[system] ${fromName}'s message to ${toName} was not delivered: ${why}.`,
      status: "done",
      parentId: parentMessageId,
      metadata: {
        systemNotice: "a2a_route_blocked",
        a2aBlockReason: reason,
        a2aFromAgentId: fromAgentId,
        a2aToAgentId: toAgentId,
        ...(run ? { a2aRunId: run.id } : {}),
      },
    });
    this.repository.saveMessage(notice);
    this.events.publish(conversationId, { type: "message", message: notice });
  }

  private publishCollaborationTimeout(run: CollaborationRun): void {
    if (run.timeoutNotified) return;
    run.timeoutNotified = true;
    const timeoutMinutes = Math.round(run.taskTimeoutMs / 60_000);
    const notice = createMessage({
      conversationId: run.conversationId,
      fromType: "agent",
      fromId: "chorus-system",
      content: `[system] Automatic collaboration stopped after the ${timeoutMinutes}-minute task limit.`,
      status: "done",
      metadata: {
        systemNotice: "a2a_task_timeout",
        a2aRunId: run.id,
        a2aTaskTimeoutMinutes: timeoutMinutes,
      },
    });
    this.repository.saveMessage(notice);
    run.timeoutNotice = notice;
    this.events.publish(run.conversationId, { type: "message", message: notice });
    logger.warn(
      {
        conversationId: run.conversationId,
        runId: run.id,
        timeoutMinutes,
      },
      "Agent collaboration reached the task timeout",
    );
  }

  private finish(
    reply: Message,
    content: string,
    status: MessageStatus,
    chunks: StreamChunk[],
    startedAt: number,
    agentId: string,
    extraMetadata?: MessageMetadata,
  ): void {
    const finalMessage: Message = {
      ...reply,
      content,
      status,
      metadata: {
        model: this.registry.get(agentId)?.model,
        durationMs: Date.now() - startedAt,
        chunks,
        ...extraMetadata,
      },
    };
    this.repository.updateMessage(reply.id, content, status, finalMessage.metadata);
    this.events.publish(reply.conversationId, { type: "message", message: finalMessage });
    const durationMs = Date.now() - startedAt;
    logger.info(
      { agentId, conversationId: reply.conversationId, status, durationMs },
      "Agent invocation ended",
    );
    this.registry.setStatus(agentId, "online");
  }

  private publishA2A(
    conversationId: string,
    parentMessageId: string,
    from: string,
    request: string,
    chunk: StreamChunk,
  ): void {
    if (!chunk.threadId) return;
    if (chunk.type === "tool_call") {
      const to = String(chunk.metadata?.to ?? chunk.sourceAgentId ?? "agent");
      const message = String(chunk.metadata?.request ?? request);
      this.a2aResults.set(chunk.threadId, "");
      this.events.publish(conversationId, {
        type: "a2a_call",
        from,
        to,
        message,
        threadId: chunk.threadId,
      });
      this.events.publish(conversationId, {
        type: "tool_call_start",
        threadId: chunk.threadId,
        conversationId,
        parentMessageId,
        from,
        to,
        message,
      });
      return;
    }
    this.events.publish(conversationId, { type: "a2a_response", threadId: chunk.threadId, chunk });

    const chunkType = String(chunk.metadata?.chunkType ?? chunk.type);
    if (chunk.content && chunkType !== "thinking") {
      this.a2aResults.set(
        chunk.threadId,
        (this.a2aResults.get(chunk.threadId) ?? "") + chunk.content,
      );
    }
    if (chunkType === "error" || chunk.metadata?.status === "error") {
      this.events.publish(conversationId, {
        type: "tool_call_error",
        threadId: chunk.threadId,
        error: chunk.content || "Agent call failed",
      });
      this.a2aResults.delete(chunk.threadId);
    } else if (chunkType === "done" || chunk.metadata?.status === "done") {
      this.events.publish(conversationId, {
        type: "tool_call_result",
        threadId: chunk.threadId,
        result: this.a2aResults.get(chunk.threadId) ?? "",
      });
      this.a2aResults.delete(chunk.threadId);
    }
  }

  private async authorizeA2A(request: A2AAuthorizationRequest): Promise<A2AAuthorizationResult> {
    const mode = this.a2aPermissions.getPermission(request.conversationId);
    if (mode === "auto") return { approved: true };
    if (mode === "deny") return { approved: false, error: "A2A 调用已被禁用", reason: "denied" };
    if (request.signal?.aborted) {
      return { approved: false, error: "A2A 调用未获批准", reason: "cancelled" };
    }
    // The same forward was confirmed a moment ago at the mention gate and the
    // runtime handed the bus that approval: don't ask the user twice. Only the
    // wait is skipped — `deny` and an aborted request are still refused above,
    // and a token that is unknown, spent or out of scope falls through to a
    // normal confirmation.
    if (request.preApproval && this.preApprovals.redeem(request.preApproval, request)) {
      return { approved: true };
    }

    const since = Date.now();
    const expiresAt = since + 30_000;
    // Observation only: the decision below is returned untouched.
    const observer = this.confirmationObservers.get(request.threadId);
    const decision = new Promise<A2AAuthorizationResult>((resolve) => {
      const timeout = setTimeout(() => {
        const pending = this.pendingA2AConfirmations.get(request.threadId);
        if (!pending) return;
        this.clearPendingA2AConfirmation(request.threadId, pending);
        resolve({ approved: false, error: "A2A 调用确认超时", reason: "expired" });
      }, 30_000);
      const abort = request.signal
        ? () => {
            const pending = this.pendingA2AConfirmations.get(request.threadId);
            if (!pending) return;
            this.clearPendingA2AConfirmation(request.threadId, pending);
            resolve({ approved: false, error: "A2A 调用未获批准", reason: "cancelled" });
          }
        : undefined;
      this.pendingA2AConfirmations.set(request.threadId, {
        resolve,
        timeout,
        signal: request.signal,
        abort,
      });
      if (request.signal && abort) {
        request.signal.addEventListener("abort", abort, { once: true });
      }
      // Marked before the event goes out, so a snapshot read on it shows the wait.
      observer?.onWait(request.threadId, since, expiresAt);
      this.events.publish(request.conversationId, {
        type: "a2a_confirmation_required",
        threadId: request.threadId,
        from: request.fromAgentId,
        to: request.toAgentId,
        message: request.message,
        expiresAt,
      });
    });
    if (!observer) return decision;
    return decision.then((result) => {
      observer.onSettle(result);
      return result;
    });
  }

  /** Watch one confirm-mode wait; returns the unsubscribe. */
  private observeConfirmation(threadId: string, observer: ConfirmationObserver): () => void {
    this.confirmationObservers.set(threadId, observer);
    return () => this.confirmationObservers.delete(threadId);
  }

  private clearPendingA2AConfirmation(
    threadId: string,
    pending: typeof this.pendingA2AConfirmations extends Map<string, infer T> ? T : never,
  ): void {
    clearTimeout(pending.timeout);
    if (pending.signal && pending.abort) {
      pending.signal.removeEventListener("abort", pending.abort);
    }
    this.pendingA2AConfirmations.delete(threadId);
  }
}

function mentionKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function findAgentMessages(
  output: string,
  agents: Array<{ id: string; name: string }>,
): Array<{ agentId: string; content: string }> {
  const messages = new Map<string, string>();

  for (const line of output.split(/\r?\n/u)) {
    // Skip quoted lines (e.g. mock adapter echoes user message with > prefix)
    if (/^\s*>/u.test(line)) continue;
    const matches = agents
      .map((agent) => ({ agent, index: findAgentMention(line, agent) }))
      .filter((match) => match.index >= 0)
      .sort((left, right) => left.index - right.index);
    if (matches.length === 0) continue;

    const content = line.slice(matches[0]?.index ?? 0).trim();
    if (!content) continue;
    for (const { agent } of matches) {
      if (!messages.has(agent.id)) messages.set(agent.id, content);
    }
  }

  return [...messages].map(([agentId, content]) => ({ agentId, content }));
}

function findAgentMention(line: string, agent: { id: string; name: string }): number {
  const tokens = [...new Set([agent.name, agent.id, mentionKey(agent.name)].filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  const normalizedLine = line.toLocaleLowerCase();

  for (const token of tokens) {
    const mention = `@${token.toLocaleLowerCase()}`;
    let index = normalizedLine.indexOf(mention);
    while (index >= 0) {
      const before = line[index - 1];
      const after = line[index + mention.length];
      const startsAtBoundary = index === 0 || !/[A-Za-z0-9_]/u.test(before ?? "");
      const endsAtBoundary =
        index + mention.length === line.length || /[\s.,!?;:，。！？；：)）\]}]/u.test(after ?? "");
      if (startsAtBoundary && endsAtBoundary) return index;
      index = normalizedLine.indexOf(mention, index + mention.length);
    }
  }

  return -1;
}

function createMessage(
  input: Omit<Message, "id" | "timestamp">,
  id: string = randomUUID(),
): Message {
  return { ...input, id, timestamp: Date.now() };
}
