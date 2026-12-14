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

/**
 * Whole seconds until a pending confirmation expires, rounded up so the count
 * reaches 0 exactly at `expiresAt`; `null` once it has expired (or nothing is
 * pending). `now` is injected so callers pick the clock (the strip uses the
 * snapshot's server time plus the local ticks since it arrived).
 */
export function confirmationSecondsLeft(expiresAt: number | undefined, now: number): number | null {
  if (expiresAt === undefined) return null;
  const remainingMs = expiresAt - now;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1_000) : null;
}

interface CollaborationStatusStripProps {
  status: CollaborationStatus | null;
  /** Local time the snapshot arrived; elapsed time ticks from here without requests. */
  receivedAt: number;
  agents: Agent[];
  /**
   * Stop the shown run. Receives the run's root user message id, which the
   * existing `cancel` WebSocket event resolves to the whole collaboration run.
   * Fire-and-forget: the strip follows the next `a2a_run_update` push.
   */
  onStop?: (messageId: string) => void;
}

interface CollaborationStopButtonProps {
  stopping: boolean;
  label: string;
  onStop: () => void;
}

/**
 * Fits inside the strip's fixed h-8 pill (h-6 target, the WCAG 2.5.8 minimum)
 * so adding it never makes the overlay taller. While the run is stopping the
 * button is disabled and its visible text, also its accessible name, says so.
 */
export function CollaborationStopButton({ stopping, label, onStop }: CollaborationStopButtonProps) {
  return (
    <button
      type="button"
      disabled={stopping}
      onClick={stopping ? undefined : onStop}
      className="pointer-events-auto -mr-1.5 inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-color)] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
    >
      {label}
    </button>
  );
}

/**
 * Compact progress of the open conversation's in-flight agent collaboration:
 * participants, round N/M, elapsed time, a forward waiting for the user's
 * confirmation (and the seconds it has left) and the stopping state. Rendered as an
 * overlay at the top of the message area so showing/hiding it or the ticking
 * clock never reflows the message list. Hidden while inactive.
 */
export function CollaborationStatusStrip({
  status,
  receivedAt,
  agents,
  onStop,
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
  const localElapsedMs = Math.max(0, now - receivedAt);
  const elapsed = formatCollaborationElapsed(run.time.elapsedMs + localElapsedMs);
  const stopping = run.state === "stopping";
  // Calls the A2A permission gate holds until the user confirms them. A
  // stopping run is cancelling those waits, so it says "stopping" instead.
  const awaitingCalls = stopping
    ? []
    : run.calls.filter((call) => call.state === "awaiting_confirmation");
  const awaitingNames = [
    ...new Set(
      awaitingCalls.map(
        (call) => agents.find((agent) => agent.id === call.agentId)?.name ?? call.agentId,
      ),
    ),
  ].join(", ");
  // Ticks with the elapsed clock above (no extra timer). Measured on the
  // server's clock, which `expiresAt` uses, so local clock skew doesn't count.
  // The soonest wait decides; past it the server drops the call, so the
  // remaining time simply disappears until that push lands.
  const expiries = awaitingCalls.flatMap((call) =>
    call.awaitingConfirmation ? [call.awaitingConfirmation.expiresAt] : [],
  );
  const secondsLeft = confirmationSecondsLeft(
    expiries.length > 0 ? Math.min(...expiries) : undefined,
    run.time.startedAt + run.time.elapsedMs + localElapsedMs,
  );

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
          className={`h-2 w-2 shrink-0 rounded-full ${stopping || awaitingNames ? "bg-[var(--status-busy)]" : "bg-[var(--status-online)]"}`}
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
          {awaitingNames && (
            <span
              data-testid="collaboration-awaiting-confirmation"
              className="max-w-[16rem] shrink-0 truncate font-medium text-[var(--text-primary)]"
            >
              {t("collaborationStatus.awaitingConfirmation", { names: awaitingNames })}
            </span>
          )}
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
        {/* Outside the live region and explicitly silent: it changes every second. */}
        {secondsLeft !== null && (
          <span
            role="timer"
            aria-live="off"
            data-testid="collaboration-confirmation-countdown"
            className="-ml-1 shrink-0 whitespace-nowrap tabular-nums font-medium text-[var(--text-primary)]"
          >
            <span aria-hidden="true">· </span>
            {t("collaborationStatus.confirmationSecondsLeft", { count: secondsLeft })}
          </span>
        )}
        <span
          role="timer"
          aria-label={t("collaborationStatus.elapsed", { time: elapsed })}
          className="min-w-[4ch] shrink-0 text-right tabular-nums"
        >
          {elapsed}
        </span>
        {onStop && (
          <CollaborationStopButton
            stopping={stopping}
            label={t(stopping ? "collaborationStatus.stopPending" : "collaborationStatus.stop")}
            onStop={() => onStop(run.initiator.messageId)}
          />
        )}
      </div>
    </div>
  );
}
