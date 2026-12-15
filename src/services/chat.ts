import { randomUUID } from "node:crypto";
import type { ChatRequest } from "../config/config.ts";
import { GUARD } from "../config/guardrails.ts";
import { buildContext } from "../context/build.ts";
import { compactChat } from "../context/compact.ts";
import { type Compact, planPrompt, type PromptPlan, promptBudget } from "../context/plan.ts";
import { updateChatSummary } from "../context/summary.ts";
import { nameChat } from "../context/title.ts";
import { compactAt, measurePrompt } from "../context/window.ts";
import type { Repositories } from "../db/repositories/index.ts";
import { isSettled, type Source, type Turn, type TurnStatus } from "../domain/turn.ts";
import type { LlmCallRecord } from "../llm/call-record.ts";
import type { Completion } from "../llm/small/completer.ts";
import type { Helpers } from "../llm/small/index.ts";
import { STATUS } from "../llm/status.ts";
import type { AgentEvent, ExternalTool, TurnOptions, TurnResult } from "../llm/types.ts";
import { extractFacts } from "../memory/facts.ts";
import { searchHistory } from "../memory/search.ts";
import type { Run, RunRegistry } from "../streaming/runs.ts";
import { elapsedMs, safeTimeZone } from "../text/time.ts";
import { tokensOf } from "../text/tokens.ts";
import { friendlyError, NoEngineError } from "./errors.ts";
import type { SpendGuard } from "./spend-guard.ts";
import type { TemporaryChats } from "./temporary-chats.ts";
import { TraceRecorder } from "./tracer.ts";

const DRAFT_DEBOUNCE_MS = 400;
const UNKNOWN_MODEL = "unknown";
const MESSAGES = {
  busy: "A reply is already in progress in this chat.",
  timedOut: "This reply took too long and was stopped.",
} as const;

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

interface ReplyInput {
  history: Turn[];
  userText: string;
  tz: string;
  now: number;
  temporary: boolean;
  thinkMore: boolean;
}

/** Admits a message, records it, and starts its reply in the background. */
export function startChat(deps: ChatDeps, runs: RunRegistry, temporaryChats: TemporaryChats, request: ChatRequest): StartResult {
  const threadId = request.threadId ?? randomUUID();
  const run = runs.start(threadId);
  if (!run) return { status: 409, message: MESSAGES.busy };
  const refused = deps.guard?.admit(runs.count - 1);
  if (refused) {
    runs.finish(run);
    return { status: 429, message: refused };
  }

  const userText = request.message;
  const now = clock(deps);
  const temporary = request.incognito === true;
  const history = chatHistory(deps.store, temporaryChats, threadId, temporary, now);
  const input: ReplyInput = { history, userText, tz: safeTimeZone(request.timezone), now, temporary, thinkMore: request.thinkMore === true };

  if (temporary) {
    reply(deps, runs, run, {
      draft: () => {},
      finish: (result) => {
        if (result.status !== "failed") temporaryChats.add(threadId, { createdAt: now, userText, ...result });
      },
    }, input);
    return { run };
  }

  for (const fact of extractFacts(userText)) deps.store.facts.save(fact.key, fact.value, now);
  const turnId = deps.store.turns.begin(threadId, now, userText);
  reply(deps, runs, run, {
    draft: (text) => deps.store.turns.updateDraft(turnId, text),
    finish: (result) => deps.store.turns.finish(turnId, result),
  }, input);
  return { run };
}

const clock = (deps: ChatDeps) => (deps.now ?? Date.now)();
const modelOf = (deps: ChatDeps) => deps.currentModel?.() ?? UNKNOWN_MODEL;

/** The turns a chat sends word for word: a saved chat's turns since its last compaction, or a temporary chat's turns. */
function chatHistory(store: Repositories, temporaryChats: TemporaryChats, threadId: string, temporary: boolean, now: number): Turn[] {
  if (temporary) return temporaryChats.turns(threadId, now).filter(isSettled);
  return store.turns.since(threadId, store.compactions.get(threadId)?.throughTurnId ?? 0, GUARD.historyTurns);
}

/** Connected tools reach personal data, so a temporary chat gets none, like it gets no history tool. */
const toolsFor = (deps: ChatDeps, temporary: boolean): ExternalTool[] => (temporary ? [] : (deps.tools?.list() ?? []));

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
  const { temporary } = input;
  const now = clock(deps);
  const threadId = input.threadId ?? "";
  const history = threadId ? chatHistory(deps.store, temporaryChats, threadId, temporary, now) : [];
  const { context } = buildContext({ store: deps.store, text: "", temporary, now, tz: safeTimeZone(input.tz), threadId, history });
  const size = measurePrompt({ context, history, userText: "", tools: toolsFor(deps, temporary), historyTool: !temporary });
  return {
    usedTokens: size.total,
    compactAtTokens: compactAt(),
    windowTokens: GUARD.contextWindowTokens,
    reserveTokens: GUARD.contextReserveTokens,
    parts: { system: size.system, tools: size.tools, context: size.context, history: size.history },
    turns: history.length,
    compactions: temporary || !threadId ? 0 : (deps.store.compactions.get(threadId)?.count ?? 0),
  };
}

/** A failed small-model call carries its record on the error, so the trace still shows it. */
const recordOf = (err: unknown): LlmCallRecord | undefined => (err as { record?: LlmCallRecord } | null)?.record;

/** Charges a small-model call and adds it to the reply's trace. */
function countSmallCall(deps: ChatDeps, trace: TraceRecorder | null, completion: Completion): void {
  deps.guard?.record(completion.usage);
  trace?.smallModel(completion.usage);
  if (completion.record) trace?.llmCall(completion.record);
}

function reply(deps: ChatDeps, runs: RunRegistry, run: Run, record: TurnRecord, input: ReplyInput): void {
  const { userText, tz, now, temporary, thinkMore } = input;
  const helpers = deps.helpers?.();
  // A temporary chat leaves no trace, like it leaves no turn.
  const trace = temporary ? null : new TraceRecorder(run.threadId, userText, now);
  const draft = draftWriter(deps, record);
  let searches = 0;
  let timedOut = false;
  let plan: PromptPlan | null = null;

  const deadline = setTimeout(() => {
    timedOut = true;
    run.abort.abort();
  }, deps.runTimeoutMs ?? GUARD.replyTimeoutMs);
  deadline.unref();

  const emit = (event: AgentEvent) => {
    if (event.type === "text") {
      draft.add(event.text);
      trace?.firstText();
    }
    if (event.type === "search") {
      searches++;
      trace?.webSearch(event.query);
    }
    run.emit(event);
  };

  const canUseSmallModel = () => !temporary && !deps.guard?.overBudget();

  const compact: Compact | undefined =
    helpers?.compact && !temporary
      ? async (fold, keep) => {
          if (!canUseSmallModel()) return false;
          emit({ type: "status", text: STATUS.compacting });
          const work = () => compactChat(deps.store, helpers.compact!, run.threadId, fold, now, run.abort.signal);
          try {
            const done = trace ? await trace.stepAsync("compact", work, (d) => ({ foldedTurns: fold.length, keptTurns: keep.length, saved: d.saved })) : await work();
            countSmallCall(deps, trace, done.completion);
            return done.saved;
          } catch (err) {
            const failed = recordOf(err);
            if (failed) trace?.llmCall(failed);
            run.abort.signal.throwIfAborted();
            return false;
          }
        }
      : undefined;

  // Runs beside the answer and is capped at a few seconds, so the sidebar can show the title on "done".
  const naming =
    helpers?.title && input.history.length === 0 && canUseSmallModel()
      ? nameChat(deps.store, helpers.title, run.threadId, userText)
          .then((done) => countSmallCall(deps, trace, done))
          .catch((err) => {
            const failed = recordOf(err);
            if (failed) trace?.llmCall(failed);
          })
      : null;

  (async () => {
    try {
      plan = await planPrompt({ store: deps.store, threadId: run.threadId, userText, now, tz, temporary, history: input.history, tools: toolsFor(deps, temporary) }, compact);
      tracePrompt(trace, plan);
      run.abort.signal.throwIfAborted();

      const result = await deps.run({
        history: plan.history,
        userText,
        context: plan.context,
        tz,
        emit,
        signal: run.abort.signal,
        maxSearches: plan.maxSearches,
        effort: thinkMore ? "high" : undefined,
        onLlmCall: trace ? (call) => trace.llmCall(call) : undefined,
        ...chatTools(deps, run, trace, emit, tz, temporary),
      });
      draft.stop();
      record.finish({ assistantText: result.text, sources: result.sources, queries: result.queries, status: "ok" });
      if (result.usage) deps.guard?.record(result.usage);
      await naming;
      const saved = trace?.finish("ok", modelOf(deps), result.usage) ?? null;
      if (saved) deps.store.traces.save(saved);
      run.emit({ type: "done", threadId: run.threadId });
      if (helpers?.summarize && canUseSmallModel()) {
        // Runs after the reply, so its call is added to the trace that was already saved.
        const addToTrace = (call?: LlmCallRecord) => {
          if (trace && saved && call) deps.store.traces.save(trace.late(saved, call));
        };
        updateChatSummary(deps.store, helpers.summarize, run.threadId)
          .then((done) => {
            if (!done) return;
            deps.guard?.record(done.usage);
            addToTrace(done.record);
          })
          .catch((err) => addToTrace(recordOf(err)));
      }
    } catch (err) {
      draft.stop();
      const stopped = run.abort.signal.aborted;
      const text = draft.text();
      // What already arrived is kept, and the question stays on record either way.
      record.finish({ assistantText: text, sources: [], queries: [], status: stopped ? "interrupted" : "failed" });
      // A reply cut short never reports usage, so what it visibly consumed is estimated.
      if (text) deps.guard?.record({ model: modelOf(deps), inputTokens: estimatedPrompt(plan, userText), outputTokens: tokensOf(text.length), searches });
      if (trace) deps.store.traces.save(trace.finish(timedOut ? "timed_out" : stopped ? "interrupted" : "failed", modelOf(deps)));
      if (timedOut) run.emit({ type: "error", text: MESSAGES.timedOut });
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

/** The reply's text so far. It stays in memory and reaches disk on a debounce, so storage never slows the stream. */
function draftWriter(deps: ChatDeps, record: TurnRecord) {
  let text = "";
  let timer: NodeJS.Timeout | null = null;
  return {
    add(chunk: string) {
      text += chunk;
      timer ??= setTimeout(() => {
        timer = null;
        record.draft(text);
      }, deps.draftMs ?? DRAFT_DEBOUNCE_MS);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    text: () => text,
  };
}

const estimatedPrompt = (plan: PromptPlan | null, userText: string) => plan?.size.total ?? tokensOf(userText.length);

function tracePrompt(trace: TraceRecorder | null, plan: PromptPlan): void {
  trace?.step(
    "build_prompt",
    () => plan,
    () => ({ chars: plan.context.length, historyTurns: plan.history.length, estTokens: plan.size.total, compactAt: compactAt() }),
    () => ({ kind: "prompt", context: plan.context, historyTurns: plan.history.length, budget: promptBudget(plan) }),
  );
}

/** The history tool and connected tools for one reply, each traced as it runs. A temporary chat gets neither. */
function chatTools(deps: ChatDeps, run: Run, trace: TraceRecorder | null, emit: (event: AgentEvent) => void, tz: string, temporary: boolean): Partial<TurnOptions> {
  if (temporary) return {};
  const tools = toolsFor(deps, temporary);
  return {
    searchHistory: (query) => {
      const started = performance.now();
      const found = searchHistory(deps.store.turns, query, tz);
      trace?.history(query, found, elapsedMs(started));
      return found;
    },
    ...(tools.length && deps.tools
      ? {
          tools,
          callTool: async (name: string, args: unknown) => {
            emit({ type: "status", text: STATUS.usingTool(name) });
            const started = performance.now();
            const result = await deps.tools!.call(name, args, run.abort.signal);
            trace?.tool(name, args, result, elapsedMs(started));
            return result;
          },
        }
      : {}),
  };
}
