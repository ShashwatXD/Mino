import { GUARD } from "../config/guardrails.ts";
import type { Turn } from "../domain/turn.ts";
import { SYSTEM_PROMPT } from "../llm/prompt.ts";
import { HISTORY_TOOL } from "../llm/tools.ts";
import type { ExternalTool } from "../llm/types.ts";

/**
 * About four characters a token for English prose. Code and other scripts run denser, which the
 * reserve absorbs. Providers count exact tokens only after a request is sent, and the decision to
 * compact has to be made before it, the same way on every engine.
 */
export const tokensOf = (chars: number) => Math.ceil(chars / 4);

export const turnTokens = (t: Turn) => tokensOf(t.userText.length + t.assistantText.length);

/** Where a chat is compacted: the window minus what one reply needs for itself. */
export function compactAt(): number {
  return Math.max(1_000, GUARD.contextWindowTokens - GUARD.contextReserveTokens);
}

export interface PromptSize {
  system: number;
  tools: number;
  context: number;
  history: number;
  message: number;
  total: number;
}

/** Estimated tokens of the first request of a reply, before any tool result is added to it. */
export function measurePrompt(input: { context: string; history: Turn[]; userText: string; tools: ExternalTool[]; historyTool: boolean }): PromptSize {
  const declared = [...(input.historyTool ? [HISTORY_TOOL] : []), ...input.tools];
  const size = {
    system: tokensOf(SYSTEM_PROMPT.length),
    tools: tokensOf(JSON.stringify(declared).length),
    context: tokensOf(input.context.length),
    history: input.history.reduce((n, t) => n + turnTokens(t), 0),
    message: tokensOf(input.userText.length),
  };
  return { ...size, total: size.system + size.tools + size.context + size.history + size.message };
}

/** The newest turns that fit in the keep budget stay word for word; at least one older turn is folded. */
export function splitForCompaction(turns: Turn[], keepTokens = GUARD.compactKeepTokens): { fold: Turn[]; keep: Turn[] } {
  let start = turns.length;
  let used = 0;
  while (start > 0 && used + turnTokens(turns[start - 1]) <= keepTokens) used += turnTokens(turns[--start]);
  if (start === 0 && turns.length > 0) start = 1;
  return { fold: turns.slice(0, start), keep: turns.slice(start) };
}
