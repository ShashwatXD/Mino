import type OpenAI from "openai";
import type { ResponseInput } from "openai/resources/responses/responses";
import type { Effort } from "../../config/config.ts";
import { GUARD } from "../../config/guardrails.ts";
import { type EngineAdapter, type Reply, type RoundResult, runAgent } from "../agent.ts";
import { readableMessages, readableTools } from "../call-record.ts";
import { pastPairs } from "../format.ts";
import { EMPTY_TEXT, SYSTEM_PROMPT } from "../prompt.ts";
import { STATUS } from "../status.ts";
import { functionTools } from "../tools.ts";
import type { TurnOptions, TurnResult } from "../types.ts";

interface OpenAIOptions extends TurnOptions {
  client: { responses: Pick<OpenAI["responses"], "stream"> };
  model: string;
  effort?: Effort;
}

interface OpenAIRequest {
  model: string;
  instructions: string;
  input: ResponseInput;
  tools: object[];
  reasoning: { effort: "low" | "medium" | "high" };
  max_output_tokens: number;
  max_tool_calls: number;
}

type Item = any;

const REASONING: Record<Effort, OpenAIRequest["reasoning"]["effort"]> = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };

/** History first, then the message, then the changing context as a developer message. */
function openaiInput(options: Pick<TurnOptions, "history" | "userText" | "context" | "tz">): ResponseInput {
  const { history, userText, context, tz } = options;
  return [
    ...pastPairs(history, tz).flatMap((pair): ResponseInput => [
      { role: "user", content: pair.user },
      { role: "assistant", content: pair.assistant },
    ]),
    { role: "user", content: userText },
    { role: "developer", content: context },
  ];
}

export function runOpenAI(options: OpenAIOptions): Promise<TurnResult> {
  const { client, model, signal } = options;
  const input = openaiInput(options);
  const tools = [
    { type: "web_search" as const },
    ...functionTools(options).map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.parameters, strict: false })),
  ];
  /** Output items, reasoning included, go back unchanged so the model continues its own chain. */
  let output: Item[] = [];

  const engine: EngineAdapter<OpenAIRequest> = {
    provider: "openai",
    model,
    request: () => ({
      model,
      instructions: SYSTEM_PROMPT,
      input,
      tools,
      reasoning: { effort: REASONING[options.effort ?? "low"] },
      max_output_tokens: GUARD.maxOutputTokens,
      max_tool_calls: options.maxSearches ?? GUARD.maxWebSearches,
    }),
    async send(request, reply, round) {
      output = [];
      const stream = client.responses.stream(request as never, { signal });
      for await (const event of stream as AsyncIterable<any>) readEvent(event, reply, round);
    },
    continueWith(round, outputs) {
      input.push(...output);
      round.calls.forEach((call, i) => input.push({ type: "function_call_output", call_id: call.id, output: outputs[i] } as never));
    },
    describe: (sent) => ({
      messages: readableMessages(sent.input),
      tools: readableTools(sent.tools),
      settings: { reasoning: sent.reasoning, max_output_tokens: sent.max_output_tokens, max_tool_calls: sent.max_tool_calls },
    }),
    emptyText: () => EMPTY_TEXT,
  };

  function readEvent(event: any, reply: Reply, round: RoundResult): void {
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        reply.write(event.delta);
        break;
      case "response.web_search_call.searching":
        reply.status(STATUS.searchingWeb);
        break;
      case "response.output_text.annotation.added":
        if (event.annotation?.type === "url_citation" && event.annotation.url) reply.cite(event.annotation.url, event.annotation.title);
        break;
      case "response.output_item.done": {
        if (event.item?.type !== "web_search_call") break;
        round.usage.searches++;
        const action = event.item.action;
        if (action?.type === "search") for (const query of action.queries ?? [action.query]) reply.searched(query);
        break;
      }
      case "response.completed":
      case "response.incomplete":
        finishRound(event.response, event.type, round);
        break;
      case "response.failed":
        throw new Error(event.response?.error?.message ?? "The response failed");
    }
  }

  function finishRound(response: any, eventType: string, round: RoundResult): void {
    output = response?.output ?? [];
    const usage = response?.usage;
    round.raw = response ?? null;
    round.stopReason = response?.status ?? eventType;
    round.usage = {
      model,
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      searches: round.usage.searches,
      thinkingTokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
      cachedTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    };
    round.thoughts = output.filter((i) => i.type === "reasoning").flatMap((i) => (i.summary ?? []).map((s: any) => s.text)).join("\n\n");
    round.calls = output.filter((i) => i.type === "function_call").map((i) => ({ id: i.call_id, name: i.name, args: i.arguments }));
  }

  return runAgent(options, engine);
}
