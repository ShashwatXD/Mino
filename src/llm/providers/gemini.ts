import { ThinkingLevel, type Content, type GenerateContentConfig, type GenerateContentResponseUsageMetadata, type GoogleGenAI, type GroundingMetadata, type Part } from "@google/genai";
import type { Effort } from "../../config/config.ts";
import { GUARD } from "../../config/guardrails.ts";
import { type EngineAdapter, type Reply, type RoundResult, runAgent } from "../agent.ts";
import { readableMessages, readableTools } from "../call-record.ts";
import { pastPairs } from "../format.ts";
import { EMPTY_TEXT, REFUSAL_TEXT, SYSTEM_PROMPT } from "../prompt.ts";
import { functionTools } from "../tools.ts";
import type { TurnOptions, TurnResult } from "../types.ts";

interface GeminiOptions extends TurnOptions {
  client: { models: Pick<GoogleGenAI["models"], "generateContentStream"> };
  model: string;
  effort?: Effort;
}

interface GeminiRequest {
  model: string;
  contents: Content[];
  config: GenerateContentConfig & { thinkingConfig: { thinkingLevel: ThinkingLevel; includeThoughts: boolean }; maxOutputTokens: number };
}

type Grounding = { web?: { uri?: string; title?: string } };

/** The provider's own response of one round, kept for the trace's raw view. */
interface RawRound {
  parts: Part[];
  finishReason: string | null;
  usageMetadata: GenerateContentResponseUsageMetadata | null;
  groundingMetadata: GroundingMetadata | null;
}

const BLOCKED = /SAFETY|BLOCK|PROHIBITED|RECITATION|SPII/;
const THINKING: Record<Effort, ThinkingLevel> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.HIGH,
  max: ThinkingLevel.HIGH,
};

/** History first and the changing context last, in one tagged user turn. */
export function geminiContents(options: Pick<TurnOptions, "history" | "userText" | "context" | "tz">): Content[] {
  const { history, userText, context, tz } = options;
  return [
    ...pastPairs(history, tz).flatMap((pair): Content[] => [
      { role: "user", parts: [{ text: pair.user }] },
      { role: "model", parts: [{ text: pair.assistant }] },
    ]),
    {
      role: "user",
      parts: [{ text: `<application_context>\n${context}\n</application_context>\n\n<user_message>\n${userText}\n</user_message>` }],
    },
  ];
}

export function runGemini(options: GeminiOptions): Promise<TurnResult> {
  const { client, model, signal } = options;
  const contents = geminiContents(options);
  const declared = functionTools(options);
  const config: GeminiRequest["config"] = {
    systemInstruction: SYSTEM_PROMPT,
    tools: [
      { googleSearch: {} },
      ...(declared.length ? [{ functionDeclarations: declared.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] : []),
    ],
    // Search calls stream as parts the moment they start, so the user sees them before the answer.
    toolConfig: { includeServerSideToolInvocations: true },
    // Thought summaries arrive as parts marked `thought`, kept for the trace and never shown.
    thinkingConfig: { thinkingLevel: THINKING[options.effort ?? "low"], includeThoughts: true },
    maxOutputTokens: GUARD.maxOutputTokens,
    abortSignal: signal,
  };
  /** The model's parts of the current round, sent back unchanged because their thought signatures must match. */
  let parts: Part[] = [];

  const engine: EngineAdapter<GeminiRequest> = {
    provider: "gemini",
    model,
    request: () => ({ model, contents, config }),
    async send(request, reply, round) {
      const raw: RawRound = { parts: [], finishReason: null, usageMetadata: null, groundingMetadata: null };
      round.raw = raw;
      parts = raw.parts;
      let chunks: Grounding[] = [];
      const stream = await client.models.generateContentStream(request);
      for await (const response of stream) {
        if (response.usageMetadata) readUsage(response.usageMetadata, round, raw);
        const candidate = response.candidates?.[0];
        if (!candidate) {
          if (response.promptFeedback?.blockReason) round.stopReason = String(response.promptFeedback.blockReason);
          continue;
        }
        if (candidate.finishReason) round.stopReason = raw.finishReason = String(candidate.finishReason);
        for (const part of candidate.content?.parts ?? []) readPart(part, reply, round);
        if (candidate.groundingMetadata) chunks = readGrounding(candidate.groundingMetadata, chunks, reply, raw);
      }
      round.usage.searches = reply.round.queries.length;
      round.sources = chunks.flatMap((c) => (c.web?.uri ? [{ url: c.web.uri, title: c.web.title ?? c.web.uri }] : []));
    },
    continueWith(round, outputs) {
      contents.push({ role: "model", parts });
      contents.push({ role: "user", parts: round.calls.map((call, i) => ({ functionResponse: { id: call.id, name: call.name, response: { output: outputs[i] } } })) });
    },
    describe: (sent) => ({
      messages: readableMessages(sent.contents),
      tools: readableTools(sent.config.tools ?? []),
      settings: { thinkingLevel: sent.config.thinkingConfig.thinkingLevel, maxOutputTokens: sent.config.maxOutputTokens, includeServerSideToolInvocations: true },
    }),
    emptyText: (stopReason) => (stopReason && BLOCKED.test(stopReason) ? REFUSAL_TEXT : EMPTY_TEXT),
  };

  /** Each chunk reports running totals for its round, so the latest one wins. */
  function readUsage(u: GenerateContentResponseUsageMetadata, round: RoundResult, raw: RawRound): void {
    raw.usageMetadata = u;
    round.usage.inputTokens = (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0);
    round.usage.outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
    round.usage.thinkingTokens = u.thoughtsTokenCount ?? 0;
    round.usage.cachedTokens = u.cachedContentTokenCount ?? 0;
  }

  function readPart(part: Part, reply: Reply, round: RoundResult): void {
    parts.push(part);
    if (part.toolCall && String(part.toolCall.toolType).includes("SEARCH")) {
      const started = part.toolCall.args?.queries;
      for (const query of Array.isArray(started) ? started : []) reply.searched(query);
    }
    if (part.functionCall) round.calls.push({ id: part.functionCall.id, name: part.functionCall.name ?? "", args: part.functionCall.args ?? {} });
    else if (part.text && part.thought) round.thoughts += part.text;
    else if (part.text) reply.write(part.text);
  }

  /** Google Search runs inside the round: its queries, results and the passages the answer cites arrive as grounding. */
  function readGrounding(grounding: GroundingMetadata, chunks: Grounding[], reply: Reply, raw: RawRound): Grounding[] {
    raw.groundingMetadata = grounding;
    for (const query of grounding.webSearchQueries ?? []) reply.searched(query);
    const current = grounding.groundingChunks?.length ? grounding.groundingChunks : chunks;
    for (const chunk of current) if (chunk.web?.uri) reply.found(chunk.web.uri, chunk.web.title ?? chunk.web.uri);
    for (const support of grounding.groundingSupports ?? []) {
      for (const index of support.groundingChunkIndices ?? []) {
        const uri = current[index]?.web?.uri;
        if (uri && reply.sources.has(uri)) reply.cite(uri);
      }
    }
    return current;
  }

  return runAgent(options, engine);
}
