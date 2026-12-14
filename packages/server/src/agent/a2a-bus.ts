import { randomUUID } from "node:crypto";
import type { A2ABusLike, ConversationContext, StreamChunk } from "@chorus/shared";
import { MAX_A2A_CALL_TIMEOUT_MS, MIN_A2A_CALL_TIMEOUT_MS } from "@chorus/shared";
import type { AgentRegistry } from "./registry";
import { logger } from "../utils/logger";
import type { HubMessageRouter } from "../hub/message-router";
import type { RelayClient } from "../hub/relay-client";
import { buildAgentHandoff, findLatestUserObjective } from "./handoff";
import type { A2APreApproval } from "./pre-approvals";

export interface A2ABusOptions {
  maxDepth: number;
  callTimeoutMs: number;
  maxConcurrency: number;
}

export interface A2AAuthorizationRequest {
  conversationId: string;
  threadId: string;
  fromAgentId: string;
  toAgentId: string;
  message: string;
  signal?: AbortSignal;
  /** Set only by the runtime's own forward; see {@link A2ACallOptions}. */
  preApproval?: A2APreApproval;
}

/**
 * Server-internal options for one bus call. Not part of `A2ABusLike` or
 * `ConversationContext`, so adapters and remote peers can neither set nor
 * receive them, and they are not forwarded to nested or cross-Hub calls.
 */
export interface A2ACallOptions {
  /** The gate already approved this exact forward; the gate may redeem it once. */
  preApproval?: A2APreApproval;
}

/**
 * Why an A2A hop was not approved: the conversation policy is `deny`, the user
 * rejected the confirmation, the confirmation expired, or the request was
 * aborted (user stop / collaboration cancel) while waiting.
 */
export type A2ABlockReason = "denied" | "rejected" | "expired" | "cancelled";

export interface A2AAuthorizationResult {
  approved: boolean;
  error?: string;
  reason?: A2ABlockReason;
}

export type A2AAuthorizer = (request: A2AAuthorizationRequest) => Promise<A2AAuthorizationResult>;
export type RemoteDeliveryListener = (update: {
  threadId: string;
  conversationId: string;
  transport?: "queued" | "delivered" | "failed";
  execution?: "accepted" | "denied" | "done" | "error";
}) => void;

export class A2ABus implements A2ABusLike {
  private readonly concurrency = new Map<string, number>();
  private readonly activeCalls = new Map<
    string,
    {
      controller: AbortController;
      children: Set<string>;
      parentThreadId?: string;
    }
  >();
  private readonly callsByStack = new Map<string, string[]>();
  private hubMessageRouter?: HubMessageRouter;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly options: A2ABusOptions = {
      maxDepth: 5,
      callTimeoutMs: 5 * 60_000,
      maxConcurrency: 3,
    },
    private readonly relayClient?: RelayClient,
    private readonly authorize?: A2AAuthorizer,
    private readonly onRemoteDelivery?: RemoteDeliveryListener,
  ) {}

  setHubMessageRouter(router: HubMessageRouter): void {
    this.hubMessageRouter = router;
  }

  async *call(
    fromAgentId: string,
    toAgentId: string,
    message: string,
    context: ConversationContext,
    options: A2ACallOptions = {},
  ): AsyncGenerator<StreamChunk> {
    const stack = context.callStack ?? [fromAgentId];
    const threadId = context.a2aThreadId ?? randomUUID();
    if (stack.includes(toAgentId)) {
      yield {
        type: "error",
        content: `检测到循环调用: ${stack.join(" → ")} → ${toAgentId}`,
        threadId,
      };
      return;
    }
    if (stack.length >= this.options.maxDepth) {
      yield { type: "error", content: `超过最大调用深度 ${this.options.maxDepth}`, threadId };
      return;
    }
    const authorization = await this.authorize?.({
      conversationId: context.conversationId,
      threadId,
      fromAgentId,
      toAgentId,
      message,
      signal: context.signal,
      preApproval: options.preApproval,
    });
    if (authorization && !authorization.approved) {
      yield {
        type: "error",
        content: authorization.error ?? "A2A 调用未获批准",
        threadId,
        sourceAgentId: toAgentId,
      };
      return;
    }
    const handoffMessage = buildAgentHandoff({
      objective: findLatestUserObjective(context.history, message),
      request: message,
      fromAgent: this.registry.get(fromAgentId)?.name ?? fromAgentId,
      toAgent: this.registry.get(toAgentId)?.name ?? toAgentId,
      history: context.history,
    });
    const remoteHubId = this.registry.getRemoteAgentHub(toAgentId);
    if (remoteHubId) {
      if (!this.hubMessageRouter) {
        yield { type: "error", content: "跨 Hub 消息路由不可用", threadId };
        return;
      }
      if (this.relayClient?.state !== "connected") {
        yield { type: "error", content: "Relay 当前未连接", threadId };
        return;
      }
      const sourceAgentId = this.registry.getRemoteAgentSourceId(toAgentId);
      const separatorIndex = toAgentId.startsWith(remoteHubId) ? remoteHubId.length : -1;
      const remoteAgentId =
        sourceAgentId ??
        (separatorIndex >= 0 && [":", "/"].includes(toAgentId[separatorIndex] ?? "")
          ? toAgentId.slice(separatorIndex + 1)
          : toAgentId);
      const response = await this.hubMessageRouter.callRemoteAgent(
        remoteHubId,
        fromAgentId,
        remoteAgentId,
        handoffMessage,
        { ...context, callStack: [...stack, toAgentId], a2aThreadId: threadId },
        (update) =>
          this.onRemoteDelivery?.({
            ...update,
            threadId,
            conversationId: context.conversationId,
          }),
      );
      yield { type: "text", content: response, threadId, sourceAgentId: toAgentId };
      yield { type: "done", content: "", threadId, sourceAgentId: toAgentId };
      return;
    }
    const active = this.concurrency.get(toAgentId) ?? 0;
    if (active >= this.options.maxConcurrency) {
      yield { type: "error", content: `Agent ${toAgentId} 并发数已达上限`, threadId };
      return;
    }
    const adapter = this.registry.getAdapter(toAgentId);
    if (
      !adapter?.handleA2ACall ||
      (this.registry.getStatus(toAgentId) !== "online" &&
        this.registry.getStatus(toAgentId) !== "busy")
    ) {
      const status = this.registry.getStatus(toAgentId);
      logger.warn(
        {
          toAgentId,
          status,
          hasAdapter: Boolean(adapter),
          hasHandleA2A: Boolean(adapter?.handleA2ACall),
        },
        "A2A target agent unavailable",
      );
      yield {
        type: "error",
        content: `Agent ${toAgentId} 当前不可用 (status: ${status})`,
        threadId,
      };
      return;
    }

    this.concurrency.set(toAgentId, active + 1);
    const callTimeoutMs = validCallTimeout(context.a2aCallTimeoutMs)
      ? context.a2aCallTimeoutMs
      : this.options.callTimeoutMs;
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => {
      timeoutController.abort(
        new DOMException(
          `Agent call timed out after ${Math.ceil(callTimeoutMs / 60_000)} minutes`,
          "TimeoutError",
        ),
      );
    }, callTimeoutMs);
    timeout.unref?.();
    const controller = new AbortController();
    const parentThreadId = this.callsByStack.get(stackKey(stack))?.at(-1);
    const nextStack = [...stack, toAgentId];
    const nextStackKey = stackKey(nextStack);
    const stackCalls = this.callsByStack.get(nextStackKey) ?? [];
    stackCalls.push(threadId);
    this.callsByStack.set(nextStackKey, stackCalls);
    this.activeCalls.set(threadId, { controller, children: new Set(), parentThreadId });
    if (parentThreadId) this.activeCalls.get(parentThreadId)?.children.add(threadId);
    const signal = AbortSignal.any([
      controller.signal,
      timeoutController.signal,
      ...(context.signal ? [context.signal] : []),
    ]);
    const startedAt = Date.now();
    logger.info({ fromAgentId, toAgentId, threadId }, "A2A call started");
    let stream: AsyncGenerator<StreamChunk> | null = null;
    try {
      const callerName = this.registry.get(fromAgentId)?.name ?? fromAgentId;
      const contextSummary = summarizeContext(context.history);
      stream = adapter.handleA2ACall(fromAgentId, handoffMessage, {
        ...context,
        callStack: nextStack,
        a2aThreadId: undefined,
        a2aCallerName: callerName,
        a2aContextSummary: contextSummary,
        signal,
      });
      while (true) {
        const next = await nextWithSignal(stream.next(), signal);
        if (next.done) break;
        const chunk = next.value;
        yield { ...chunk, threadId, sourceAgentId: toAgentId };
      }
    } catch (error) {
      logger.error({ err: error, fromAgentId, toAgentId, threadId }, "A2A call failed");
      throw error;
    } finally {
      clearTimeout(timeout);
      // Ensure the adapter generator is closed even when we bailed on abort/timeout
      stream?.return(undefined).catch(() => {});
      const durationMs = Date.now() - startedAt;
      logger.info({ fromAgentId, toAgentId, threadId, durationMs }, "A2A call ended");
      const calls = this.callsByStack.get(nextStackKey) ?? [];
      const index = calls.lastIndexOf(threadId);
      if (index >= 0) calls.splice(index, 1);
      if (calls.length === 0) this.callsByStack.delete(nextStackKey);
      else this.callsByStack.set(nextStackKey, calls);
      if (parentThreadId) this.activeCalls.get(parentThreadId)?.children.delete(threadId);
      this.activeCalls.delete(threadId);
      // Decrement instead of restoring the entry snapshot: concurrent callers each
      // restoring their own captured value can drop or inflate the counter.
      const remaining = (this.concurrency.get(toAgentId) ?? 1) - 1;
      if (remaining <= 0) this.concurrency.delete(toAgentId);
      else this.concurrency.set(toAgentId, remaining);
    }
  }

  cancel(threadId: string): boolean {
    const call = this.activeCalls.get(threadId);
    if (!call) return false;
    for (const childThreadId of [...call.children]) this.cancel(childThreadId);
    call.controller.abort(new DOMException("A2A call cancelled", "AbortError"));
    return true;
  }
}

function validCallTimeout(value: number | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_A2A_CALL_TIMEOUT_MS &&
    value <= MAX_A2A_CALL_TIMEOUT_MS
  );
}

function summarizeContext(history: ConversationContext["history"]): string {
  const messages = history.slice(-5).map((message) => {
    const speaker = message.fromType === "user" ? "User" : message.fromId;
    const content = message.content.replace(/\s+/gu, " ").trim();
    return `${speaker}: ${content.length > 240 ? `${content.slice(0, 237)}...` : content}`;
  });
  const summary = messages.join("\n");
  return summary.length > 1_200 ? `${summary.slice(0, 1_197)}...` : summary;
}

function stackKey(stack: string[]): string {
  return stack.join("\u0000");
}

function nextWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("A2A call aborted", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}
