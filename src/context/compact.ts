import { GUARD } from "../config/guardrails.ts";
import type { Repositories } from "../db/repositories/index.ts";
import type { Turn } from "../domain/turn.ts";
import type { Completion } from "../llm/small/completer.ts";
import type { Compactor } from "../llm/small/compact.ts";

/**
 * Folds the given turns, and the chat's earlier compaction, into one summary. Turns after the
 * last folded one are then the only ones sent word for word. Nothing is deleted: search_history
 * still finds every folded turn's exact words.
 */
export async function compactChat(store: Repositories, compact: Compactor, threadId: string, fold: Turn[], now: number, signal: AbortSignal): Promise<{ completion: Completion; saved: boolean }> {
  const previous = store.compactions.get(threadId)?.text ?? null;
  // The newest folded turns matter most, so a very long stretch loses its oldest turns first.
  const turns: { user: string; assistant: string }[] = [];
  let budget = GUARD.compactInputChars - (previous?.length ?? 0);
  for (const t of [...fold].reverse()) {
    const size = t.userText.length + t.assistantText.length;
    if (size > budget && turns.length > 0) break;
    turns.unshift({ user: t.userText, assistant: t.assistantText.slice(0, Math.max(0, budget - t.userText.length)) });
    budget -= size;
  }
  const completion = await compact({ previous, turns }, AbortSignal.any([signal, AbortSignal.timeout(GUARD.compactTimeoutMs)]));
  const text = completion.text.trim().slice(0, GUARD.compactSummaryChars);
  if (!text) return { completion, saved: false };
  store.compactions.save(threadId, text, fold.at(-1)!.id, now);
  return { completion, saved: true };
}
