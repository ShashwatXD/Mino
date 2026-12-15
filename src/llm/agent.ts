import type { Provider } from "../config/config.ts";
import { GUARD } from "../config/guardrails.ts";
import type { Source } from "../domain/turn.ts";
import { errorText, type LlmCallRecord, snapshot } from "./call-record.ts";
import { citedFirst, paragraphJoin } from "./format.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { type CallCounter, runFunctionCall } from "./tools.ts";
import { elapsedMs } from "../text/time.ts";
import { type AgentEvent, emptyUsage, type TurnOptions, type TurnResult, type Usage } from "./types.ts";

export interface ToolCall {
  id?: string;
  name: string;
  args: unknown;
}

/** What one API request produced. Engines fill it while streaming, so a failed request still shows what arrived. */
export interface RoundResult {
  calls: ToolCall[];
  usage: Usage & { thinkingTokens?: number; cachedTokens?: number };
  stopReason: string | null;
  thoughts: string;
  sources: { url: string; title: string }[];
  raw: unknown;
  /** Anthropic paused a server-side search: send the same conversation again, with no new input. */
  paused?: boolean;
}

/** How one provider sends a round and continues from it. The loop, limits, tracing and reply state are shared. */
export interface EngineAdapter<Request extends object> {
  provider: Provider;
  model: string;
  /** The request body for the next round, built from the conversation so far. */
  request(): Request;
  /** Streams one round, writing text, searches and sources into the reply as they arrive. */
  send(request: Request, reply: Reply, round: RoundResult): Promise<void>;
  /** Adds the model's turn and the tool results, so the next request continues from them. */
  continueWith(round: RoundResult, outputs: string[]): void;
  /** Adds the model's paused turn unchanged. Only engines that can pause need it. */
  resume?(round: RoundResult): void;
  /** The parts of a sent request the traces page shows, besides the system prompt. */
  describe(sent: Request): Pick<LlmCallRecord["request"], "messages" | "tools" | "settings">;
  /** What the user sees when the model wrote nothing. */
  emptyText(stopReason: string | null): string;
}

/** Everything the user has been shown in one reply, across rounds. */
export class Reply {
  text = "";
  readonly queries: string[] = [];
  readonly sources = new Map<string, Source>();
  readonly usage: Usage;
  stopReason: string | null = null;
  /** Text and searches of the current round only, for its trace. */
  round = { text: "", queries: [] as string[] };
  private afterTools = false;

  constructor(model: string, private readonly emit: (event: AgentEvent) => void) {
    this.usage = emptyUsage(model);
  }

  write(chunk: string): void {
    const piece = paragraphJoin(this.text, chunk, this.afterTools);
    this.afterTools = false;
    this.text += piece;
    this.round.text += piece;
    this.emit({ type: "text", text: piece });
  }

  searched(query: unknown): void {
    if (typeof query !== "string" || !query || this.queries.includes(query)) return;
    this.queries.push(query);
    this.round.queries.push(query);
    this.emit({ type: "search", query });
  }

  status(text: string): void {
    this.emit({ type: "status", text });
  }

  /** Keeps the first title seen for a URL. */
  found(url: string, title: string, pageAge?: string): void {
    if (!this.sources.has(url)) this.sources.set(url, { url, title: title || url, ...(pageAge ? { pageAge } : {}), cited: false });
  }

  cite(url: string, title?: string): void {
    const known = this.sources.get(url);
    this.sources.set(url, { url, title: known?.title ?? (title || url), ...(known?.pageAge ? { pageAge: known.pageAge } : {}), cited: true });
  }

  startRound(afterTools: boolean): void {
    this.round = { text: "", queries: [] };
    this.afterTools = afterTools;
  }

  addUsage(usage: Usage): void {
    this.usage.inputTokens += usage.inputTokens;
    this.usage.outputTokens += usage.outputTokens;
    this.usage.searches += usage.searches;
  }

  finish(emptyText: string): TurnResult {
    if (!this.text) {
      this.text = emptyText;
      this.emit({ type: "text", text: emptyText });
    }
    const sources = citedFirst(this.sources);
    this.emit({ type: "sources", sources });
    return { text: this.text, sources, queries: this.queries, stopReason: this.stopReason, usage: this.usage };
  }
}

const emptyRound = (model: string): RoundResult => ({
  calls: [],
  usage: emptyUsage(model),
  stopReason: null,
  thoughts: "",
  sources: [],
  raw: null,
});

/**
 * The ReAct loop every engine runs: the model reasons and may call tools, Mino runs them and
 * feeds the results back, until the model answers or a limit is reached.
 */
export async function runAgent<Request extends object>(options: TurnOptions, engine: EngineAdapter<Request>): Promise<TurnResult> {
  const reply = new Reply(engine.model, options.emit);
  const count: CallCounter = { history: 0, external: 0 };
  let requests = 0;
  let pauses = 0;
  let afterTools = false;

  for (let round = 1; round <= GUARD.maxRounds; ) {
    const request = engine.request();
    const sent = options.onLlmCall ? (snapshot(request) as Request) : null;
    const result = emptyRound(engine.model);
    const startedAt = performance.now();
    requests++;
    reply.startRound(afterTools);
    afterTools = false;
    const trace = (error?: unknown) => {
      if (sent) options.onLlmCall?.(callRecord(engine, sent, result, reply, requests, startedAt, error));
    };

    try {
      await engine.send(request, reply, result);
    } catch (err) {
      trace(err);
      throw err;
    }
    trace();
    reply.addUsage(result.usage);
    reply.stopReason = result.stopReason;

    if (result.paused && engine.resume) {
      if (++pauses > GUARD.maxServerPauses) break;
      engine.resume(result);
      continue;
    }
    // Tool results from the last allowed round would never reach the model, so the tools are not run.
    if (result.calls.length === 0 || round === GUARD.maxRounds) break;

    const outputs: string[] = [];
    // One at a time, so the per-reply limits count calls in order.
    for (const call of result.calls) outputs.push(await runFunctionCall(options, call.name, call.args, count));
    engine.continueWith(result, outputs);
    afterTools = true;
    round++;
  }

  return reply.finish(engine.emptyText(reply.stopReason));
}

function callRecord<Request extends object>(
  engine: EngineAdapter<Request>,
  sent: Request,
  result: RoundResult,
  reply: Reply,
  round: number,
  startedAt: number,
  error?: unknown,
): LlmCallRecord {
  return {
    purpose: "answer",
    round,
    provider: engine.provider,
    model: engine.model,
    startedAt,
    durationMs: elapsedMs(startedAt),
    request: { system: SYSTEM_PROMPT, ...engine.describe(sent) },
    response: {
      text: reply.round.text,
      thoughts: result.thoughts,
      toolCalls: result.calls.map((c) => ({ name: c.name, args: c.args })),
      stopReason: result.stopReason,
      webQueries: [...reply.round.queries],
      sources: result.sources,
    },
    usage: result.usage,
    raw: { request: sent, response: snapshot(result.raw) },
    ...(error ? { error: errorText(error) } : {}),
  };
}
