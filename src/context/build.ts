import type { Repositories } from "../db/repositories/index.ts";
import type { Turn } from "../domain/turn.ts";
import { GUARD } from "../config/guardrails.ts";
import { renderContext } from "../memory/render.ts";

// Re-checking a list of items needs a search per item, so those replies get a higher cap.
const RECHECK = /still (correct|true|valid|accurate|right)|\b(has|have|did)\b.*\b(chang|updat|ship)|changed since|any (price|pricing) change/i;

interface BuildOptions {
  store: Repositories;
  now: number;
  tz: string;
  threadId: string;
  history: Turn[];
  text: string;
  /** A temporary chat neither uses nor shows the user's memory. */
  temporary?: boolean;
}

interface BuiltContext {
  context: string;
  maxSearches: number;
}

/** The always-on layers. Exact past turns come only from the model's search_history calls. */
export function buildContext(options: BuildOptions): BuiltContext {
  const { store, now, tz, threadId, history, text, temporary } = options;
  const maxSearches = RECHECK.test(text) ? GUARD.maxWebSearchesRecheck : GUARD.maxWebSearches;
  if (temporary) return { context: renderContext(now, tz), maxSearches };
  // A compacted chat carries its compacted summary. Turns left out for any other reason have the running summary stand in.
  const compaction = store.compactions.get(threadId);
  const dropped = store.turns.countSince(threadId, compaction?.throughTurnId ?? 0) > history.length;
  const chatSummary = compaction?.text ?? (dropped ? store.summaries.get(threadId)?.text ?? null : null);
  const layers = { recentChats: store.threads.recent(GUARD.recentChats, threadId), chatSummary };
  return { context: renderContext(now, tz, store.facts.list(), layers), maxSearches };
}
