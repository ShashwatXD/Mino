import { randomUUID } from "node:crypto";
import type { ChatRequest } from "../config/config.ts";
import { GUARD } from "../config/guardrails.ts";
import { buildContext } from "../context/build.ts";
import { compactChat } from "../context/compact.ts";
import { updateChatSummary } from "../context/summary.ts";
import { nameChat } from "../context/title.ts";
import { compactAt, measurePrompt, splitForCompaction } from "../context/window.ts";
import type { Repositories } from "../db/repositories/index.ts";
import type { Source, Turn, TurnStatus } from "../domain/turn.ts";
import type { Helpers } from "../llm/small/index.ts";
import type { LlmCallRecord } from "../llm/call-record.ts";
import type { AgentEvent, ExternalTool, TurnOptions, TurnResult } from "../llm/types.ts";
import { extractFacts } from "../memory/facts.ts";
import { fitHistory } from "../memory/history.ts";
import { searchHistory } from "../memory/search.ts";
import type { Run, RunRegistry } from "../streaming/runs.ts";
import { safeTimeZone } from "../text/time.ts";
import { friendlyError, NoEngineError } from "./errors.ts";
import { estimateTokens, type SpendGuard } from "./spend-guard.ts";
import type { TemporaryChats } from "./temporary-chats.ts";
import { TraceRecorder } from "./tracer.ts";

const DRAFT_DEBOUNCE_MS = 400;

export interface ChatDeps {
  store: Repositories;
  run: (options: TurnOptions) => Promise<TurnResult>;
  guard?: SpendGuard;
  helpers?: () => Helpers;
  currentModel?: () => string;
  now?: () => number;
  runTimeoutMs?: number;
  draftMs?: number;
  /** Tools from connected MCP servers. */
  tools?: {
    list: () => ExternalTool[];
    call: (name: string, args: unknown, signal?: AbortSignal) => Promise<string>;
  };
}

export type StartResult = { run: Run } | { status: 409 | 429; message: string };

/** Where a reply is kept: the database for a normal chat, process memory for a temporary one. */
interface TurnRecord {
  draft(text: string): void;
  finish(result: { assistantText: string; sources: Source[]; queries: string[]; status: TurnStatus }): void;
}

/** Admits a message, records it, and starts its reply in the background. */
export function startChat(deps: ChatDeps, runs: RunRegistry, temporaryChats: TemporaryChats, request: ChatRequest): StartResult {
  const threadId = request.threadId ?? randomUUID();
  const run = runs.start(threadId);
  if (!run) return { status: 409, message: "A reply is already in progress in this chat." };
  const refused = deps.guard?.admit(runs.count - 1);
  if (refused) {
    runs.finish(run);
    return { status: 429, message: refused };
  }

  const userText = request.message;
  const tz = safeTimeZone(request.timezone);
  const now = (deps.now ?? Date.now)();
  const temporary = request.incognito === true;
  const settled = (t: Turn) => t.status === "ok" || t.status === "interrupted";

  if (temporary) {
    const history = temporaryChats.turns(threadId, now).filter(settled);
    const record: TurnRecord = {
      draft: () => {},
      finish: (result) => {
        if (result.status !== "failed") temporaryChats.add(threadId, { createdAt: now, userText, ...result });
      },
    };
    reply(deps, runs, run, record, { history, userText, tz, now, temporary, thinkMore: request.thinkMore === true });
    return { run };
  }

  for (const fact of extractFacts(userText)) deps.store.facts.save(fact.key, fact.value, now);
  const history = chatSince(deps.store, threadId);
  const turnId = deps.store.turns.begin(threadId, now, userText);
  const record: TurnRecord = {
    draft: (text) => deps.store.turns.updateDraft(turnId, text),
    finish: (result) => deps.store.turns.finish(turnId, result),
  };
  reply(deps, runs, run, record, { history, userText, tz, now, temporary, thinkMore: request.thinkMore === true });
  return { run };
}

/** What a saved chat sends word for word: every settled turn since its last compaction. */
function chatSince(store: Repositories, threadId: string): Turn[] {
  return store.turns.since(threadId, store.compactions.get(threadId)?.throughTurnId ?? 0, GUARD.historyTurns);
}

/** How full a chat's context is: the estimated first request of its next reply, before the message is typed. */
export interface ContextUsage {
  usedTokens: number;
  compactAtTokens: number;
  windowTokens: number;
  reserveTokens: number;
  parts: { system: number; tools: number; context: number; history: number };
  turns: number;
  compactions: number;
}

export function contextUsage(deps: ChatDeps, temporaryChats: TemporaryChats, input: { threadId: string | null; temporary: boolean; tz: string }): ContextUsage {
  const now = (deps.now ?? Date.now)();
  const tz = safeTimeZone(input.tz);
  const threadId = input.threadId ?? "";
  const settled = (t: Turn) => t.status === "ok" || t.status === "interrupted";
  const history = !input.threadId ? [] : input.temporary ? temporaryChats.turns(threadId, now).filter(settled) : chatSince(deps.store, threadId);
  const { context } = buildContext({ store: deps.store, text: "", temporary: input.temporary, now, tz, threadId, history });
  const size = measurePrompt({ context, history, userText: "", tools: input.temporary ? [] : (deps.tools?.list() ?? []), historyTool: !input.temporary });
  return {
    usedTokens: size.total,
    compactAtTokens: compactAt(),
    windowTokens: GUARD.contextWindowTokens,
    reserveTokens: GUARD.contextReserveTokens,
    parts: { system: size.system, tools: size.tools, context: size.context, history: size.history },
    turns: history.length,
    compactions: input.temporary || !input.threadId ? 0 : (deps.store.compactions.get(threadId)?.count ?? 0),
  };
}

function reply(deps: ChatDeps, runs: RunRegistry, run: Run, record: TurnRecord, input: { history: Turn[]; userText: string; tz: string; now: number; temporary: boolean; thinkMore: boolean }): void {
  const { userText, tz, now, temporary, thinkMore } = input;
  let history = input.history;
  // A temporary chat leaves no trace, like it leaves no turn.
  const trace = temporary ? null : new TraceRecorder(run.threadId, userText, now);
  let text = "";
  let context = "";
  let timer: NodeJS.Timeout | null = null;
  let searches = 0;
  let timedOut = false;
  // A hung provider must not hold a reply, or its cost, open forever.
  const deadline = setTimeout(() => {
    timedOut = true;
    run.abort.abort();
  }, deps.runTimeoutMs ?? GUARD.replyTimeoutMs);
  deadline.unref();

  // Tokens stay in memory and reach disk on a debounce, so storage never slows the stream.
  const flushLater = () => {
    timer ??= setTimeout(() => {
      timer = null;
      record.draft(text);
    }, deps.draftMs ?? DRAFT_DEBOUNCE_MS);
  };
  const clearDraftTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const emit = (event: AgentEvent) => {
    if (event.type === "text") {
      text += event.text;
      trace?.firstText();
      flushLater();
    }
    if (event.type === "search") {
      searches++;
      trace?.webSearch(event.query);
    }
    run.emit(event);
  };

  (async () => {
    const helpers = deps.helpers?.();
    const naming =
      helpers?.title && !temporary && history.length === 0 && !deps.guard?.overBudget()
        ? // The call itself is traced as "llm · title" with its full request and response.
          nameChat(deps.store, helpers.title, run.threadId, userText)
            .then((done) => {
              deps.guard?.record(done.usage);
              trace?.smallModel(done.usage);
              if (done.record) trace?.llmCall(done.record);
            })
            .catch((err) => {
              if (err?.record) trace?.llmCall(err.record);
            })
        : null;
    try {
      const tools = !temporary ? (deps.tools?.list() ?? []) : [];
      const measure = () => {
        const built = buildContext({ store: deps.store, text: userText, temporary, now, tz, threadId: run.threadId, history });
        return { built, size: measurePrompt({ context: built.context, history, userText, tools, historyTool: !temporary }) };
      };
      let plan = measure();
      const before = plan.size.total;
      // Before the prompt fills the window, earlier turns are folded into a summary, keeping the reserve free for this reply.
      if (plan.size.total > compactAt()) {
        const { fold, keep } = splitForCompaction(history);
        if (fold.length && !temporary && helpers?.compact && !deps.guard?.overBudget()) {
          emit({ type: "status", text: "Summarizing earlier messages" });
          const work = () => compactChat(deps.store, helpers.compact!, run.threadId, fold, now, run.abort.signal);
          try {
            const done = trace
              ? await trace.stepAsync("compact", work, (d) => ({ foldedTurns: fold.length, keptTurns: keep.length, saved: d.saved }))
              : await work();
            deps.guard?.record(done.completion.usage);
            trace?.smallModel(done.completion.usage);
            if (done.completion.record) trace?.llmCall(done.completion.record);
            if (done.saved) history = keep;
          } catch (err) {
            if ((err as { record?: LlmCallRecord })?.record) trace?.llmCall((err as { record: LlmCallRecord }).record);
          }
          run.abort.signal.throwIfAborted();
          plan = measure();
        }
        // Whatever still does not fit gives way oldest first. Search still reaches those turns.
        if (plan.size.total > compactAt()) {
          const room = compactAt() - (plan.size.total - plan.size.history);
          history = fitHistory(history, Math.max(0, room) * 4);
          plan = measure();
        }
      }
      const built = plan.built;
      const size = plan.size;
      trace?.step("build_prompt", () => built, () => ({ chars: built.context.length, historyTurns: history.length, estTokens: size.total, compactAt: compactAt() }), () => ({
        kind: "prompt",
        context: built.context,
        historyTurns: history.length,
        budget: { ...size, before, compactAt: compactAt(), window: GUARD.contextWindowTokens, reserve: GUARD.contextReserveTokens },
      }));
      context = built.context;
      run.abort.signal.throwIfAborted();

      const model = deps.currentModel?.() ?? "unknown";
      const answer = () => deps.run({
        history,
        userText,
        context,
        tz,
        emit,
        signal: run.abort.signal,
        maxSearches: built.maxSearches,
        effort: thinkMore ? "high" : undefined,
        // A temporary chat gets no history tool, so nothing from the user's past reaches it.
        onLlmCall: trace ? (record) => trace.llmCall(record) : undefined,
        searchHistory: temporary
          ? undefined
          : (query) => {
              const started = performance.now();
              const found = searchHistory(deps.store.turns, query, tz);
              trace?.history(query, found, Math.round(performance.now() - started));
              return found;
            },
        // Connected tools reach personal data too, so a temporary chat gets none of them either.
        ...(deps.tools && !temporary && deps.tools.list().length
          ? {
              tools: deps.tools.list(),
              callTool: async (name: string, args: unknown) => {
                emit({ type: "status", text: `Using ${name.split("__")[0]}` });
                const started = performance.now();
                const result = await deps.tools!.call(name, args, run.abort.signal);
                trace?.tool(name, args, result, Math.round(performance.now() - started));
                return result;
              },
            }
          : {}),
      });
      // Each API request inside the answer is traced on its own as "llm · round N".
      const result = await answer();
      clearDraftTimer();
      record.finish({ assistantText: result.text, sources: result.sources, queries: result.queries, status: "ok" });
      if (result.usage) deps.guard?.record(result.usage);
      // The title call started with the reply and is capped at a few seconds, so the sidebar can show it on "done".
      await naming;
      const saved = trace ? trace.finish("ok", model, result.usage) : null;
      if (saved) deps.store.traces.save(saved);
      run.emit({ type: "done", threadId: run.threadId });
      if (helpers?.summarize && !temporary && !deps.guard?.overBudget()) {
        // The summary runs after the reply, so its call is added to the trace that was already saved.
        const addToTrace = (record?: LlmCallRecord) => {
          if (trace && saved && record) deps.store.traces.save(trace.late(saved, record));
        };
        updateChatSummary(deps.store, helpers.summarize, run.threadId)
          .then((done) => {
            if (!done) return;
            deps.guard?.record(done.usage);
            addToTrace(done.record);
          })
          .catch((err) => addToTrace(err?.record));
      }
    } catch (err) {
      clearDraftTimer();
      const stopped = run.abort.signal.aborted;
      // What already arrived is kept, and the question stays on record either way.
      record.finish({ assistantText: text, sources: [], queries: [], status: stopped ? "interrupted" : "failed" });
      // A reply cut short never reports usage, so what it visibly consumed is estimated.
      if (text) {
        const prompt = history.reduce((n, t) => n + t.userText.length + t.assistantText.length, context.length + userText.length);
        deps.guard?.record({ model: deps.currentModel?.() ?? "unknown", inputTokens: estimateTokens(prompt), outputTokens: estimateTokens(text.length), searches });
      }
      if (trace) deps.store.traces.save(trace.finish(timedOut ? "timed_out" : stopped ? "interrupted" : "failed", deps.currentModel?.() ?? "unknown"));
      if (timedOut) run.emit({ type: "error", text: "This reply took too long and was stopped." });
      else if (stopped) run.emit({ type: "stopped" });
      else {
        if (!(err instanceof NoEngineError)) console.error(err);
        run.emit({ type: "error", text: friendlyError(err) });
      }
    } finally {
      clearTimeout(deadline);
      runs.finish(run);
    }
  })();
}
