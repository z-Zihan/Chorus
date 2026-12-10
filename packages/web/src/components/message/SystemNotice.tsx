import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { Message } from "@/store/chatStore";
import { useAgentStore } from "@/store/agentStore";

const HOP_REASONS = ["timeout", "cancelled", "blocked", "round_limit", "error"] as const;
const BLOCK_REASONS = ["denied", "rejected", "expired"] as const;

type HopReason = (typeof HOP_REASONS)[number];
type BlockReason = (typeof BLOCK_REASONS)[number];

export interface UnansweredHop {
  fromAgentId: string;
  toAgentId: string;
  reason: HopReason;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * Validates `metadata.a2aUnansweredHops` at runtime. Returns `undefined` when the
 * field is absent and `null` when it is present but not a non-empty list of
 * well-formed hops, so callers can fall back to the existing rendering.
 */
export function parseUnansweredHops(value: unknown): UnansweredHop[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return null;
  const hops: UnansweredHop[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) return null;
    const { fromAgentId, toAgentId, parentMessageId, reason } = item as Record<string, unknown>;
    if (!isNonEmptyString(fromAgentId) || !isNonEmptyString(toAgentId)) return null;
    if (parentMessageId !== undefined && typeof parentMessageId !== "string") return null;
    if (!isOneOf(HOP_REASONS, reason)) return null;
    hops.push({ fromAgentId, toAgentId, reason });
  }
  return hops;
}

function parseBlockedRoute(
  metadata: Record<string, unknown>,
): { fromAgentId?: string; toAgentId: string; reason: BlockReason } | null {
  const { a2aFromAgentId, a2aToAgentId, a2aBlockReason } = metadata;
  if (!isNonEmptyString(a2aToAgentId) || !isOneOf(BLOCK_REASONS, a2aBlockReason)) return null;
  if (a2aFromAgentId !== undefined && !isNonEmptyString(a2aFromAgentId)) return null;
  return { fromAgentId: a2aFromAgentId, toAgentId: a2aToAgentId, reason: a2aBlockReason };
}

function UnansweredHopList({ hops }: { hops: UnansweredHop[] }) {
  const { t } = useTranslation("chat");
  const agents = useAgentStore((state) => state.agents);
  const titleId = useId();
  const nameOf = (agentId: string) => agents.find((agent) => agent.id === agentId)?.name ?? agentId;

  return (
    <div className="mt-1.5 text-left">
      <p id={titleId} className="font-medium text-[var(--text-secondary)]">
        {t("a2aUnansweredHops.title")}
      </p>
      <ul aria-labelledby={titleId} className="list-disc pl-5">
        {hops.map((hop, index) => (
          <li key={`${hop.fromAgentId}-${hop.toAgentId}-${index}`}>
            {t("a2aUnansweredHops.item", {
              target: nameOf(hop.toAgentId),
              from: nameOf(hop.fromAgentId),
              reason: t(`a2aUnansweredHops.reason.${hop.reason}`),
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PillNotice({ children }: { children: string }) {
  return (
    <div className="flex justify-center py-2">
      <span
        role="status"
        className="max-w-[90%] rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-center text-xs leading-5 text-[var(--text-tertiary)]"
      >
        {children}
      </span>
    </div>
  );
}

function ListNotice({ text, hops }: { text: string; hops: UnansweredHop[] }) {
  // A list cannot live inside the inline pill, so notices with one use a block card.
  return (
    <div className="flex justify-center py-2">
      <div
        role="status"
        className="max-w-[90%] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs leading-5 text-[var(--text-tertiary)]"
      >
        <p className="text-center">{text}</p>
        <UnansweredHopList hops={hops} />
      </div>
    </div>
  );
}

function BlockedRouteText({
  route,
}: {
  route: { fromAgentId?: string; toAgentId: string; reason: BlockReason };
}) {
  const { t } = useTranslation("chat");
  const agents = useAgentStore((state) => state.agents);
  const nameOf = (agentId: string) => agents.find((agent) => agent.id === agentId)?.name ?? agentId;
  const reason = t(`a2aRouteBlocked.reason.${route.reason}`);
  return (
    <PillNotice>
      {route.fromAgentId
        ? t("a2aRouteBlocked.withSender", {
            from: nameOf(route.fromAgentId),
            to: nameOf(route.toAgentId),
            reason,
          })
        : t("a2aRouteBlocked.message", { to: nameOf(route.toAgentId), reason })}
    </PillNotice>
  );
}

/** Renders a `[system]` notice; notices without recognised metadata show their content. */
export function SystemNotice({ message }: { message: Message }) {
  const { t } = useTranslation("chat");
  const metadata = message.metadata ?? {};
  const fallback = message.content.replace("[system]", "").trim();

  if (metadata.systemNotice === "a2a_round_limit" || metadata.systemNotice === "a2a_task_timeout") {
    const text =
      metadata.systemNotice === "a2a_round_limit"
        ? t("a2aRoundLimitReached", { count: Number(metadata.a2aMaxRounds ?? 12) })
        : t("a2aTaskTimeoutReached", { count: Number(metadata.a2aTaskTimeoutMinutes ?? 20) });
    const hops = parseUnansweredHops(metadata.a2aUnansweredHops);
    return hops ? <ListNotice text={text} hops={hops} /> : <PillNotice>{text}</PillNotice>;
  }

  if (metadata.systemNotice === "a2a_unanswered_hops") {
    const hops = parseUnansweredHops(metadata.a2aUnansweredHops);
    if (hops) return <ListNotice text={t("a2aUnansweredHops.summary")} hops={hops} />;
  }

  if (metadata.systemNotice === "a2a_route_blocked") {
    const route = parseBlockedRoute(metadata);
    if (route) return <BlockedRouteText route={route} />;
  }

  return <PillNotice>{fallback}</PillNotice>;
}
