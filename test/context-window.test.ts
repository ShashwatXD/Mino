import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, test } from "node:test";
import { DEFAULT_GUARDRAILS, setGuardrails } from "../src/config/guardrails.ts";
import { createRepositories } from "../src/db/repositories/index.ts";
import { createApp } from "../src/http/app.ts";
import type { CompactRequest } from "../src/llm/small/compact.ts";
import type { TurnOptions } from "../src/llm/types.ts";

const usage = { model: "s", inputTokens: 1, outputTokens: 1, searches: 0 };
const servers: Server[] = [];
after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
afterEach(() => setGuardrails(DEFAULT_GUARDRAILS));

/** Each turn is 4,000 characters, about 1,000 tokens. */
const long = (n: number) => `${n} `.padEnd(2_000, "x");

async function app(compact: (r: CompactRequest) => Promise<{ text: string; usage: typeof usage }> = async () => ({ text: "Compacted: they compared hosting", usage })) {
  const store = createRepositories(":memory:");
  for (let i = 1; i <= 8; i++) store.turns.save({ threadId: "t", createdAt: i, userText: long(i), assistantText: long(i), sources: [], queries: [], status: "ok" });
  const seen: TurnOptions[] = [];
  const compactions: CompactRequest[] = [];
  const server = createServer(
    createApp({
      store,
      helpers: () => ({ compact: (r) => (compactions.push(r), compact(r)) }),
      run: async (options) => (seen.push(options), { text: "ok", sources: [], queries: [], stopReason: "end_turn" }),
    }),
  );
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const chat = (message: string, threadId = "t") => fetch(`${base}/api/chat`, { method: "POST", body: JSON.stringify({ threadId, message }) }).then((r) => r.text());
  const meter = (query: string) => fetch(`${base}/api/context?${query}`).then((r) => r.json());
  return { store, seen, compactions, chat, meter };
}

test("a chat under the window is sent whole and not compacted", async () => {
  const { seen, compactions, chat } = await app();
  await chat("next");
  assert.equal(compactions.length, 0);
  assert.equal(seen[0].history.length, 8);
});

test("before the window fills, older turns are folded into a summary and the newest stay word for word", async () => {
  setGuardrails({ contextWindowTokens: 8_000, contextReserveTokens: 2_000, compactKeepTokens: 2_000 });
  const { store, seen, compactions, chat } = await app();
  const stream = await chat("next");
  assert.match(stream, /Summarizing earlier messages/);
  assert.deepEqual(compactions[0].turns.map((t) => t.user.split(" ")[0]), ["1", "2", "3", "4", "5", "6"]);
  assert.deepEqual(seen[0].history.map((t) => t.userText.split(" ")[0]), ["7", "8"]);
  assert.match(seen[0].context, /<chat_history_summary>\nCompacted: they compared hosting/);
  assert.equal(store.compactions.get("t")?.count, 1);

  // The next message starts from the compaction, so it needs no new one.
  await chat("again");
  assert.equal(compactions.length, 1);
  assert.equal(seen[1].history.length, 3);
});

test("a second compaction continues the first summary", async () => {
  setGuardrails({ contextWindowTokens: 8_000, contextReserveTokens: 2_000, compactKeepTokens: 2_000 });
  const { store, compactions, chat } = await app();
  await chat("next");
  for (let i = 9; i <= 14; i++) store.turns.save({ threadId: "t", createdAt: i, userText: long(i), assistantText: long(i), sources: [], queries: [], status: "ok" });
  await chat("more");
  assert.equal(compactions[1].previous, "Compacted: they compared hosting");
  assert.equal(compactions[1].turns[0].user.split(" ")[0], "7", "only turns after the first compaction are folded");
  assert.equal(store.compactions.get("t")?.count, 2);
});

test("a failed compaction drops the oldest turns instead, and the reply still runs", async () => {
  setGuardrails({ contextWindowTokens: 8_000, contextReserveTokens: 2_000 });
  const { store, seen, chat } = await app(async () => { throw new Error("429"); });
  assert.match(await chat("next"), /"done"/);
  assert.equal(store.compactions.get("t"), null);
  const sent = seen[0].history.reduce((n, t) => n + t.userText.length + t.assistantText.length, 0) / 4;
  assert.ok(sent < 6_000 && seen[0].history.length < 8, `history cut to fit, ${seen[0].history.length} turns`);
  assert.equal(seen[0].history.at(-1)!.userText.split(" ")[0], "8", "the newest turn is kept");
});

test("the meter reports what the next message would carry", async () => {
  const { meter, chat } = await app();
  const empty = await meter("");
  assert.equal(empty.turns, 0);
  assert.equal(empty.compactAtTokens, 48_000);
  assert.equal(empty.windowTokens, 64_000);
  const full = await meter("threadId=t&tz=Asia/Kolkata");
  assert.equal(full.turns, 8);
  assert.ok(full.parts.history >= 8_000);
  assert.equal(full.usedTokens, full.parts.system + full.parts.tools + full.parts.context + full.parts.history);

  setGuardrails({ contextWindowTokens: 8_000, contextReserveTokens: 2_000, compactKeepTokens: 2_000 });
  await chat("next");
  const after = await meter("threadId=t");
  assert.equal(after.compactions, 1);
  assert.ok(after.usedTokens < full.usedTokens);
  assert.ok(after.usedTokens < after.compactAtTokens);
});
