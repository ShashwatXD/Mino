import Anthropic from "@anthropic-ai/sdk";
import type { Effort } from "../../config/config.ts";
import { GUARD } from "../../config/guardrails.ts";
import type { Turn } from "../../domain/turn.ts";
import { type EngineAdapter, type Reply, runAgent } from "../agent.ts";
import { readableMessages, readableTools } from "../call-record.ts";
import { pastPairs } from "../format.ts";
import { EMPTY_TEXT, REFUSAL_TEXT, SYSTEM_PROMPT } from "../prompt.ts";
import { STATUS } from "../status.ts";
import { functionTools } from "../tools.ts";
import type { TurnOptions, TurnResult } from "../types.ts";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type Block = any;

interface AnthropicOptions extends TurnOptions {
  client: Pick<Anthropic, "beta">;
  model: string;
  effort: Effort;
}

interface AnthropicRequest {
  model: string;
  max_tokens: number;
  betas: string[];
  fallbacks: string;
  thinking: { type: "adaptive" };
  output_config: { effort: Effort };
  system: { type: "text"; text: string; cache_control: { type: "ephemeral" } }[];
  tools: object[];
  messages: MessageParam[];
}

const WEB_SEARCH_TOOL = "web_search_20260209";
const BETAS = ["server-side-fallback-2026-07-01"];

/** Plain text only, so history stays a stable, cacheable, append-only prefix. */
function historyMessages(history: Turn[], tz: string): MessageParam[] {
  const pairs = pastPairs(history, tz);
  return pairs.flatMap((pair, i): MessageParam[] => [
    { role: "user", content: pair.user },
    {
      role: "assistant",
      content: [{ type: "text", text: pair.assistant, ...(i === pairs.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}) }],
    },
  ]);
}

function usageOf(model: string, reported: any = {}) {
  const cached = reported.cache_read_input_tokens ?? 0;
  return {
    model,
    inputTokens: (reported.input_tokens ?? 0) + cached + (reported.cache_creation_input_tokens ?? 0),
    outputTokens: reported.output_tokens ?? 0,
    searches: reported.server_tool_use?.web_search_requests ?? 0,
    cachedTokens: cached,
  };
}

export function runTurn(options: AnthropicOptions): Promise<TurnResult> {
  const { client, model, effort, history, userText, context, tz, signal } = options;
  const messages: MessageParam[] = [
    ...historyMessages(history, tz),
    { role: "user", content: userText },
    // An operator message after the cached prefix, so the changing clock never breaks caching.
    { role: "system", content: context } as unknown as MessageParam,
  ];
  const tools = [
    { type: WEB_SEARCH_TOOL, name: "web_search", max_uses: options.maxSearches ?? GUARD.maxWebSearches },
    ...functionTools(options).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
  ];
  /** The model's full content goes back unchanged, so thinking blocks stay valid. */
  let content: Block[] = [];

  const engine: EngineAdapter<AnthropicRequest> = {
    provider: "anthropic",
    model,
    request: () => ({
      model,
      max_tokens: GUARD.maxOutputTokens,
      betas: BETAS,
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort },
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools,
      messages,
    }),
    async send(request, reply, round) {
      const stream = client.beta.messages.stream(request as unknown as Anthropic.Beta.Messages.MessageCreateParamsStreaming, { signal });
      const searchInputs = new Map<number, string>();
      for await (const event of stream as AsyncIterable<any>) readEvent(event, searchInputs, reply);
      const message: any = await stream.finalMessage();
      content = message.content ?? [];
      round.raw = message;
      round.stopReason = message.stop_reason;
      round.usage = usageOf(model, message.usage);
      round.paused = message.stop_reason === "pause_turn";
      round.thoughts = content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n\n");
      round.sources = content.flatMap((b) => (b.type === "web_search_tool_result" && Array.isArray(b.content) ? b.content.map((r: any) => ({ url: r.url, title: r.title })) : []));
      // Tool blocks cut off by another stop reason cannot be answered, so they end the reply.
      if (message.stop_reason === "tool_use") round.calls = content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input }));
    },
    continueWith(round, outputs) {
      messages.push({ role: "assistant", content: content as never });
      messages.push({ role: "user", content: round.calls.map((call, i) => ({ type: "tool_result", tool_use_id: call.id, content: outputs[i] })) as never });
    },
    // The server resumes from the trailing server_tool_use block, so no user message is added.
    resume: () => messages.push({ role: "assistant", content: content as never }),
    describe: (sent) => ({
      messages: readableMessages(sent.messages),
      tools: readableTools(sent.tools),
      settings: { max_tokens: sent.max_tokens, thinking: "adaptive", effort },
    }),
    emptyText: (stopReason) => (stopReason === "refusal" ? REFUSAL_TEXT : EMPTY_TEXT),
  };

  function readEvent(event: any, searchInputs: Map<number, string>, reply: Reply): void {
    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "server_tool_use" && block.name === "web_search") searchInputs.set(event.index, "");
      else if (block.type === "web_search_tool_result") {
        if (!Array.isArray(block.content)) reply.status(STATUS.searchFailed);
        else for (const r of block.content) if (r.type === "web_search_result") reply.found(r.url, r.title, r.page_age ?? undefined);
      }
    } else if (event.type === "content_block_delta") {
      const delta = event.delta;
      if (delta.type === "text_delta") reply.write(delta.text);
      else if (delta.type === "input_json_delta" && searchInputs.has(event.index)) searchInputs.set(event.index, searchInputs.get(event.index) + delta.partial_json);
      else if (delta.type === "citations_delta" && delta.citation?.url) reply.cite(delta.citation.url, delta.citation.title);
    } else if (event.type === "content_block_stop" && searchInputs.has(event.index)) {
      reply.searched(parseQuery(searchInputs.get(event.index)!));
      searchInputs.delete(event.index);
    }
  }

  return runAgent(options, engine);
}

/** A malformed partial input only costs the status line; the server still ran the search. */
function parseQuery(json: string): unknown {
  try {
    return JSON.parse(json || "{}").query;
  } catch {
    return undefined;
  }
}
