import type { Agent } from "@chorus/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { AgentSelector } from "./AgentSelector";

const agents = [
  { id: "agent-claude", name: "Claude", status: "online", ownerType: "local" },
  { id: "agent-codex", name: "Codex", status: "online", ownerType: "local" },
] as Agent[];

// Server rendering reads zustand's initial snapshot, so feed the selector directly.
vi.mock("@/store/agentStore", () => ({
  useAgentStore: <T,>(selector: (state: { agents: Agent[] }) => T) => selector({ agents }),
}));

function trigger(value: string[]) {
  const html = renderToStaticMarkup(
    <AgentSelector
      agentIds={agents.map((agent) => agent.id)}
      isGroup
      value={value}
      onValueChange={() => {}}
    />,
  );
  const button = /<button[^>]*>/u.exec(html)?.[0] ?? "";
  const [, prefix = "", text = ""] =
    /<span class="truncate"><span class="sr-only">([^<]*)<\/span>([^<]*)<\/span>/u.exec(html) ?? [];
  // No aria-label: the name comes from content, i.e. the sr-only prefix + visible text
  // (browsers add a space after the absolutely positioned sr-only span).
  return { hasAriaLabel: button.includes("aria-label"), label: prefix + text, text };
}

describe("AgentSelector trigger accessible name", () => {
  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    ["en", [], "Select agents", "Select agent:Select agents"],
    ["en", ["agent-claude"], "Claude", "Select agent:Claude"],
    ["en", ["agent-claude", "agent-codex"], "2 agents", "Select agent:2 agents"],
    ["zh-CN", [], "选择 Agents", "选择 Agent：选择 Agents"],
    ["zh-CN", ["agent-codex"], "Codex", "选择 Agent：Codex"],
    ["zh-CN", ["agent-claude", "agent-codex"], "2 个 Agents", "选择 Agent：2 个 Agents"],
  ])("%s %j contains the visible text in its name", async (language, value, text, label) => {
    await i18n.changeLanguage(language);
    const rendered = trigger(value);
    expect(rendered).toEqual({ hasAriaLabel: false, text, label });
    expect(rendered.label).toContain(rendered.text);
  });
});
