import { GUARD } from "../config/guardrails.ts";
import type { Repositories } from "../db/repositories/index.ts";
import type { Turn } from "../domain/turn.ts";
import type { ExternalTool } from "../llm/types.ts";
import { fitHistory } from "../memory/history.ts";
import { charsOf } from "../text/tokens.ts";
import { buildContext } from "./build.ts";
import { compactAt, measurePrompt, type PromptSize, splitForCompaction } from "./window.ts";

export interface PromptInput {
  store: Repositories;
  threadId: string;
  userText: string;
  now: number;
  tz: string;
  temporary: boolean;
  history: Turn[];
  tools: ExternalTool[];
}

export interface PromptPlan {
  context: string;
  maxSearches: number;
  /** The turns sent word for word, after any compaction or trimming. */
  history: Turn[];
  size: PromptSize;
  /** Estimated tokens before anything was folded or left out. */
  before: number;
}

/** Folds the given older turns into the chat's summary. Resolves true when the summary was saved. */
export type Compact = (fold: Turn[], keep: Turn[]) => Promise<boolean>;

/**
 * Builds the prompt and keeps it under the compaction point: older turns are folded into a
 * summary first, and whatever still does not fit gives way oldest first. Search still reaches them.
 */
export async function planPrompt(input: PromptInput, compact?: Compact): Promise<PromptPlan> {
  let history = input.history;
  const measure = () => {
    const built = buildContext({ store: input.store, text: input.userText, temporary: input.temporary, now: input.now, tz: input.tz, threadId: input.threadId, history });
    const size = measurePrompt({ context: built.context, history, userText: input.userText, tools: input.tools, historyTool: !input.temporary });
    return { ...built, size };
  };

  let plan = measure();
  const before = plan.size.total;
  if (plan.size.total > compactAt() && compact) {
    const { fold, keep } = splitForCompaction(history);
    if (fold.length && (await compact(fold, keep))) {
      history = keep;
      plan = measure();
    }
  }
  if (plan.size.total > compactAt()) {
    const room = compactAt() - (plan.size.total - plan.size.history);
    history = fitHistory(history, charsOf(Math.max(0, room)));
    plan = measure();
  }
  return { context: plan.context, maxSearches: plan.maxSearches, history, size: plan.size, before };
}

/** The numbers the traces page shows for a prompt. */
export function promptBudget(plan: PromptPlan) {
  return { ...plan.size, before: plan.before, compactAt: compactAt(), window: GUARD.contextWindowTokens, reserve: GUARD.contextReserveTokens };
}
