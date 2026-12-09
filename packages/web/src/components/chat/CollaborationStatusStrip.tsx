import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Agent, CollaborationStatus } from "@chorus/shared";

/** `m:ss`, or `h:mm:ss` past an hour. */
export function formatCollaborationElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

interface CollaborationStatusStripProps {
  status: CollaborationStatus | null;
  /** Local time the snapshot arrived; elapsed time ticks from here without requests. */
  receivedAt: number;
  agents: Agent[];
}

/**
 * Compact progress of the open conversation's in-flight agent collaboration:
 * participants, round N/M, elapsed time and the stopping state. Rendered as an
 * overlay at the top of the message area so showing/hiding it or the ticking
 * clock never reflows the message list. Hidden while inactive.
 */
export function CollaborationStatusStrip({
  status,
  receivedAt,
  agents,
}: CollaborationStatusStripProps) {
  const { t } = useTranslation("chat");
  // Several runs can overlap (one per user message); show the newest.
  const run = status?.active ? status.runs.at(-1) : undefined;
  const otherRuns = status?.active ? Math.max(0, status.runs.length - 1) : 0;
  const [now, setNow] = useState(() => Date.now());
  const running = Boolean(run);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);

  if (!run) return null;

  const names = run.participants
    .map((agentId) => agents.find((agent) => agent.id === agentId)?.name ?? agentId)
    .join(", ");
  const elapsed = formatCollaborationElapsed(run.time.elapsedMs + Math.max(0, now - receivedAt));
  const stopping = run.state === "stopping";

  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-4">
      <div
        role="group"
        aria-label={t("collaborationStatus.label")}
        data-testid="collaboration-status-strip"
        className="pointer-events-auto flex h-8 max-w-full items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs text-[var(--text-secondary)] shadow-[var(--shadow-pop)]"
      >
        <span
          aria-hidden="true"
          className={`h-2 w-2 shrink-0 rounded-full ${stopping ? "bg-[var(--status-busy)]" : "bg-[var(--status-online)]"}`}
        />
        {/* Announced politely on meaningful changes only; the clock lives outside. */}
        <span role="status" className="flex min-w-0 items-center gap-2">
          {names && (
            <>
              <span className="sr-only">{t("collaborationStatus.participants", { names })}</span>
              <span aria-hidden="true" className="min-w-0 truncate text-[var(--text-primary)]">
                {names}
              </span>
            </>
          )}
          <span className="shrink-0 whitespace-nowrap">
            {t("collaborationStatus.round", { used: run.rounds.used, max: run.rounds.max })}
          </span>
          {stopping && (
            <span className="shrink-0 whitespace-nowrap font-medium text-[var(--text-primary)]">
              {t(`collaborationStatus.stopping.${run.stopReason ?? "unknown"}`)}
            </span>
          )}
          {otherRuns > 0 && (
            <span className="shrink-0 whitespace-nowrap text-[var(--text-tertiary)]">
              {t("collaborationStatus.moreRuns", { count: otherRuns })}
            </span>
          )}
        </span>
        <span
          role="timer"
          aria-label={t("collaborationStatus.elapsed", { time: elapsed })}
          className="min-w-[4ch] shrink-0 text-right tabular-nums"
        >
          {elapsed}
        </span>
      </div>
    </div>
  );
}
