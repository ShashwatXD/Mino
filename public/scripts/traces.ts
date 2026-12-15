// The traces page: a list of saved replies, a waterfall of each reply's steps, and an inspector
// that shows exactly what entered the model's context window and in what format.

interface Message { role: string; content: string }
interface LlmDetail {
  kind: "llm"; purpose: string; round?: number; provider: string; model: string; durationMs: number; costUsd: number; error?: string;
  request: { system: string; messages: Message[]; tools: { name: string; description?: string; parameters?: unknown }[]; settings: Record<string, unknown> };
  response: { text: string; thoughts: string; toolCalls: { name: string; args: unknown }[]; stopReason: string | null; webQueries: string[]; sources: { url: string; title: string }[] };
  usage: { inputTokens: number; outputTokens: number; searches: number; thinkingTokens?: number; cachedTokens?: number };
  raw: { request: unknown; response: unknown };
}
interface Budget { system: number; tools: number; context: number; history: number; message: number; total: number; before: number; compactAt: number; window: number; reserve: number }
type Detail =
  | LlmDetail
  | { kind: "tool"; server: string; tool: string; arguments: unknown; result: string }
  | { kind: "history"; query: Record<string, unknown>; result: string }
  | { kind: "prompt"; context: string; historyTurns: number; budget?: Budget }
  | { kind: "web_search"; query: string };
interface SpanView { name: string; startMs: number; durationMs: number; attributes: Record<string, string | number | boolean>; detail?: Detail }
interface TraceView {
  id: string; threadId: string; startedAt: number; question: string; model: string;
  status: "ok" | "interrupted" | "failed" | "timed_out";
  firstTokenMs: number | null; totalMs: number; inputTokens: number; outputTokens: number;
  webSearches: number; historyCalls: number; llmCalls?: number; toolCalls?: number; costUsd: number; spans?: SpanView[];
}

// ---- Small helpers ---------------------------------------------------------

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const seconds = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`);
const duration = (ms: number) => (ms < 1000 ? `${ms}ms` : seconds(ms));
const dollars = (usd: number) => `$${usd.toFixed(usd < 0.01 ? 4 : 3)}`;
const count = (n: number) => n.toLocaleString("en-US");
const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
/** The same estimate the server uses to decide when to compact. */
const tokensOf = (chars: number) => Math.ceil(chars / 4);
const when = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const pretty = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

// ---- Formats ---------------------------------------------------------------

type Format = "json" | "xml" | "markdown" | "text";

/** What shape a piece of text has, as the model receives it. */
function formatOf(text: string): Format {
  const t = text.trim();
  if ((t.startsWith("{") || t.startsWith("[")) && (() => { try { JSON.parse(t); return true; } catch { return false; } })()) return "json";
  if (/<\/?[a-z_][\w-]*(\s[^<>]*)?>/i.test(t) && /<\/[a-z_][\w-]*>/i.test(t)) return "xml";
  if (/(^|\n)\s*(#{1,6} |[-*] |\d+\. |\|.+\|)|\*\*[^*]+\*\*|`[^`]+`/.test(t)) return "markdown";
  return "text";
}

const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Escapes first, then only wraps known tokens in spans, so no text from a trace becomes markup. */
function highlight(text: string, format: Format): string {
  const safe = escapeHtml(text);
  if (format === "json") {
    return safe.replace(/("(?:[^"\\]|\\.)*")(\s*:)?|\b(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b(true|false|null)\b/gi, (_m, str, colon, num, lit) =>
      str ? (colon ? `<span class="tk-key">${str}</span>${colon}` : `<span class="tk-str">${str}</span>`) : num ? `<span class="tk-num">${num}</span>` : `<span class="tk-lit">${lit}</span>`,
    );
  }
  let out = safe;
  if (format === "xml" || format === "markdown") out = out.replace(/&lt;\/?[A-Za-z_][\w:-]*(?:\s(?:(?!&gt;).)*)?&gt;/g, (m) => `<span class="tk-tag">${m}</span>`);
  if (format === "markdown" || format === "xml") out = out.replace(/(^|\n)(#{1,6} [^\n]*)/g, (_m, nl, h) => `${nl}<span class="tk-key">${h}</span>`);
  // Mino's own tool-call and tool-result markers in readable transcripts.
  out = out.replace(/(^|\n)(→ calls [\w.-]+|← result (?:of|for) [^\n:]+:|\[thinking\]|\[built-in [^\]\n]*\]?|\[web results\])/g, (_m, nl, mark) => `${nl}<span class="tk-mark">${mark}</span>`);
  return out;
}

function codeBlock(text: string, format: Format = formatOf(text), clamp = true): HTMLElement {
  const wrap = make("div", "code");
  const pre = make("pre");
  pre.innerHTML = highlight(text || "(empty)", format);
  wrap.append(pre);
  const lines = text.split("\n").length;
  if (clamp && (lines > 18 || text.length > 2400)) {
    wrap.classList.add("clamped");
    const more = make("button", "code-more mono", `Show all · ${count(lines)} lines`);
    more.type = "button";
    more.addEventListener("click", () => {
      const open = wrap.classList.toggle("clamped");
      more.textContent = open ? `Show all · ${count(lines)} lines` : "Show less";
    });
    wrap.append(more);
  }
  return wrap;
}

function fmtBadge(format: Format): HTMLElement {
  return make("span", `fmt fmt-${format}`, format === "xml" ? "XML-tagged" : format === "json" ? "JSON" : format === "markdown" ? "Markdown" : "Plain text");
}

function sizeLabel(text: string): string {
  return `${count(text.length)} chars · ≈${k(tokensOf(text.length))} tok`;
}

/** A titled piece of content with its format and size, the building block of every inspector tab. */
function card(title: string, text: string, opts: { role?: string; note?: string; format?: Format; open?: boolean } = {}): HTMLElement {
  const box = make("details", "card");
  box.open = opts.open ?? true;
  const head = make("summary", "card-head");
  if (opts.role) head.append(make("span", `role role-${opts.role}`, opts.role));
  head.append(make("span", "card-title", title));
  const format = opts.format ?? formatOf(text);
  head.append(make("span", "card-meta mono", sizeLabel(text)), fmtBadge(format));
  box.append(head);
  if (opts.note) box.append(make("p", "card-note", opts.note));
  box.append(codeBlock(text, format));
  return box;
}

function kv(pairs: [string, string | number | null | undefined][]): HTMLElement {
  const list = make("dl", "kv");
  for (const [key, value] of pairs) {
    if (value === undefined || value === null || value === "") continue;
    list.append(make("dt", "mono", key), make("dd", "", String(value)));
  }
  return list;
}

function copyButton(label: string, value: unknown): HTMLElement {
  const button = make("button", "ghost mono", label);
  button.type = "button";
  button.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(pretty(value)); button.textContent = "Copied"; }
    catch { button.textContent = "Could not copy"; }
    setTimeout(() => (button.textContent = label), 1500);
  });
  return button;
}

// ---- Span kinds ------------------------------------------------------------

type Kind = "prompt" | "llm" | "small" | "tool" | "history" | "web" | "compact" | "step";
const KIND_LABEL: Record<Kind, string> = { prompt: "PROMPT", llm: "LLM", small: "LLM·S", tool: "TOOL", history: "MEMORY", web: "WEB", compact: "COMPACT", step: "STEP" };

function kindOf(span: SpanView): Kind {
  const d = span.detail;
  if (d?.kind === "llm") return d.purpose === "answer" ? "llm" : "small";
  if (d?.kind === "tool") return "tool";
  if (d?.kind === "history") return "history";
  if (d?.kind === "web_search" || span.name === "web_search") return "web";
  if (d?.kind === "prompt" || span.name === "build_prompt") return "prompt";
  if (span.name === "compact") return "compact";
  return "step";
}

function spanLabel(span: SpanView): string {
  const d = span.detail;
  if (d?.kind === "llm") return d.purpose === "answer" ? `answer · round ${d.round ?? "?"}` : d.purpose;
  if (d?.kind === "tool") return `${d.server} · ${d.tool}`;
  if (d?.kind === "history") return "search_history";
  if (d?.kind === "web_search") return d.query;
  if (span.name === "build_prompt") return "build context";
  if (span.name === "compact") return "compact chat";
  return span.name;
}

/** One short line of what a span did, for its waterfall row. */
function spanHint(span: SpanView): string {
  const d = span.detail;
  const a = span.attributes;
  if (d?.kind === "llm") {
    const parts = [`${k(d.usage.inputTokens)} in`, `${k(d.usage.outputTokens)} out`];
    if (d.response.toolCalls.length) parts.push(`→ ${d.response.toolCalls.map((c) => c.name).join(", ")}`);
    else if (d.response.text) parts.push(`wrote ${k(d.response.text.length)} chars`);
    if (d.error) parts.push("error");
    return parts.join(" · ");
  }
  if (d?.kind === "tool" || d?.kind === "history") return `${k(d.result.length)} chars back`;
  if (d?.kind === "prompt") return d.budget ? `≈${k(d.budget.total)} tok · ${d.historyTurns} turns` : `${k(d.context.length)} chars · ${d.historyTurns} turns`;
  if (span.name === "compact") return `${a.foldedTurns ?? "?"} folded · ${a.keptTurns ?? "?"} kept`;
  return Object.entries(a).slice(0, 3).map(([key, v]) => `${key}: ${v}`).join(" · ");
}

// ---- What a request is made of ---------------------------------------------

type Part = "system" | "tools" | "context" | "history" | "message" | "calls" | "results";
const PART_LABEL: Record<Part, string> = {
  system: "System prompt",
  tools: "Tool definitions",
  context: "Application context",
  history: "Earlier turns",
  message: "New user message",
  calls: "Model's tool calls",
  results: "Tool results",
};
const PART_NOTE: Record<Part, string> = {
  system: "Fixed instructions, cached by the provider",
  tools: "Names, descriptions and JSON schemas",
  context: "Time, facts, recent chats, chat summary",
  history: "This chat's turns, word for word",
  message: "What the user just typed",
  calls: "Earlier rounds of this reply",
  results: "What tools sent back",
};
const PARTS: Part[] = ["system", "tools", "context", "history", "message", "calls", "results"];

interface Piece { part: Part; role: string; title: string; text: string }

/** Splits a request into labelled pieces in the order the model reads them. */
function piecesOf(d: LlmDetail): Piece[] {
  const pieces: Piece[] = [];
  if (d.request.system) pieces.push({ part: "system", role: "system", title: "System prompt", text: d.request.system });
  if (d.request.tools.length) pieces.push({ part: "tools", role: "tools", title: `${d.request.tools.length} tool definitions`, text: JSON.stringify(d.request.tools, null, 2) });
  const messages = d.request.messages;
  // The new message is the last plain user message; everything plain before it is an earlier turn.
  const isPlainUser = (m: Message) => m.role === "user" && !/^\s*← result/.test(m.content);
  let lastUser = -1;
  messages.forEach((m, i) => { if (isPlainUser(m)) lastUser = i; });
  messages.forEach((m, i) => {
    const c = m.content;
    if (m.role === "system" || m.role === "developer") {
      pieces.push({ part: "context", role: m.role, title: "Application context", text: c });
      return;
    }
    // Gemini carries the context and the message together in one tagged user turn.
    const tagged = c.match(/^<application_context>\n?([\s\S]*?)\n?<\/application_context>\s*<user_message>\n?([\s\S]*?)\n?<\/user_message>\s*$/);
    if (tagged) {
      pieces.push({ part: "context", role: "user", title: "Application context", text: tagged[1] });
      pieces.push({ part: i === lastUser ? "message" : "history", role: "user", title: i === lastUser ? "New user message" : "Earlier user turn", text: tagged[2] });
      return;
    }
    if (/^\s*← result/.test(c) || m.role === "tool") {
      pieces.push({ part: "results", role: "tool", title: "Tool result", text: c });
      return;
    }
    if (m.role !== "user" && (/^\s*(→ calls|\[built-in|\[thinking\])/.test(c))) {
      pieces.push({ part: "calls", role: m.role, title: "Tool call", text: c });
      return;
    }
    if (i === lastUser) pieces.push({ part: "message", role: "user", title: "New user message", text: c });
    else pieces.push({ part: i > lastUser && lastUser >= 0 ? "calls" : "history", role: m.role, title: m.role === "user" ? "Earlier user turn" : "Earlier answer", text: c });
  });
  return pieces;
}

/** A stacked bar of parts with a legend table, the picture of one context window. */
function composition(rows: { part: Part; tokens: number; chars?: number; formats?: Set<Format>; pieces?: number }[], scale: number, markers: { at: number; label: string }[] = []): HTMLElement {
  const box = make("div", "comp");
  const bar = make("div", "comp-bar");
  const total = rows.reduce((n, r) => n + r.tokens, 0);
  for (const r of rows) {
    if (!r.tokens) continue;
    const seg = make("i", `p-${r.part}`);
    seg.style.width = `${(r.tokens / scale) * 100}%`;
    seg.title = `${PART_LABEL[r.part]} · ≈${count(r.tokens)} tokens`;
    bar.append(seg);
  }
  for (const m of markers) {
    const mark = make("b", "comp-mark");
    mark.style.left = `${Math.min(100, (m.at / scale) * 100)}%`;
    mark.dataset.label = m.label;
    bar.append(mark);
  }
  box.append(bar);
  const table = make("table", "comp-table");
  const head = make("tr");
  for (const h of ["Part", "Holds", "Format", "Chars", "≈ Tokens", "Share"]) head.append(make("th", "mono", h));
  table.append(head);
  for (const r of rows) {
    if (!r.tokens && r.part !== "message") continue;
    const tr = make("tr");
    const name = make("td", "comp-name");
    name.append(make("i", `sw p-${r.part}`), document.createTextNode(PART_LABEL[r.part] + (r.pieces && r.pieces > 1 ? ` ×${r.pieces}` : "")));
    const fmts = make("td");
    for (const f of r.formats ?? []) fmts.append(fmtBadge(f));
    tr.append(name, make("td", "comp-note", PART_NOTE[r.part]), fmts, make("td", "num", r.chars === undefined ? "—" : count(r.chars)), make("td", "num", count(r.tokens)), make("td", "num", total ? `${Math.round((r.tokens / total) * 100)}%` : "—"));
    table.append(tr);
  }
  box.append(table);
  return box;
}

// ---- Inspector tabs --------------------------------------------------------

function tabs(entries: [string, () => HTMLElement[]][]): HTMLElement {
  const box = make("div", "tabs");
  const bar = make("div", "tab-bar");
  bar.setAttribute("role", "tablist");
  const panel = make("div", "tab-panel");
  panel.setAttribute("role", "tabpanel");
  const buttons = entries.map(([label, build], i) => {
    const b = make("button", "tab mono", label);
    b.type = "button";
    b.setAttribute("role", "tab");
    b.addEventListener("click", () => {
      buttons.forEach((o) => o.setAttribute("aria-selected", String(o === b)));
      panel.replaceChildren(...build());
      activeTab = label;
    });
    if (i === 0) b.setAttribute("aria-selected", "true");
    return b;
  });
  bar.append(...buttons);
  box.append(bar, panel);
  // Keeps the same tab open when moving between spans of the same kind.
  const start = entries.findIndex(([label]) => label === activeTab);
  (buttons[start >= 0 ? start : 0]).click();
  return box;
}
let activeTab = "";

function llmInspector(d: LlmDetail, budget: Budget | null): HTMLElement[] {
  const pieces = piecesOf(d);
  const u = d.usage;

  const windowTab = (): HTMLElement[] => {
    const rows = PARTS.map((part) => {
      const mine = pieces.filter((p) => p.part === part);
      const chars = mine.reduce((n, p) => n + p.text.length, 0);
      return { part, chars, tokens: tokensOf(chars), formats: new Set(mine.map((p) => formatOf(p.text))), pieces: mine.length };
    });
    const estimate = rows.reduce((n, r) => n + r.tokens, 0);
    const scale = Math.max(estimate, budget?.window ?? 0, u.inputTokens);
    const markers = budget && d.purpose === "answer" ? [{ at: budget.compactAt, label: `compact at ${k(budget.compactAt)}` }, { at: budget.window, label: `window ${k(budget.window)}` }] : [];
    const stats = make("div", "stats");
    for (const [label, value, hint] of [
      ["Estimated in", `≈${k(estimate)}`, "chars ÷ 4"],
      ["Reported in", k(u.inputTokens), "by the provider"],
      ["Cached", u.cachedTokens ? k(u.cachedTokens) : "0", u.inputTokens ? `${Math.round(((u.cachedTokens ?? 0) / u.inputTokens) * 100)}% of input` : ""],
      ["Out", k(u.outputTokens), u.thinkingTokens ? `${k(u.thinkingTokens)} thinking` : "incl. thinking"],
    ] as [string, string, string][]) {
      const s = make("div", "stat");
      s.append(make("span", "mono", label), make("strong", "", value), make("small", "", hint));
      stats.append(s);
    }
    const note = make("p", "hint", d.purpose === "answer"
      ? "Every round resends the whole conversation so far, so tool results from earlier rounds count again. The provider's count includes its own tool scaffolding and web results, so it can differ from the estimate."
      : "A small-model call: one instruction and one message, no tools.");
    return [stats, composition(rows, scale, markers), note];
  };

  const messagesTab = (): HTMLElement[] => {
    const intro = make("p", "hint", `${pieces.length} pieces, in the order the model reads them. ${d.request.messages.length} API messages.`);
    return [intro, ...pieces.map((p, i) => card(`${i + 1}. ${p.title}`, p.text, { role: p.role, open: p.part === "message" || p.part === "results" || p.part === "context", note: PART_NOTE[p.part] }))];
  };

  const responseTab = (): HTMLElement[] => {
    const out: HTMLElement[] = [kv([
      ["Stop reason", d.response.stopReason],
      ["Duration", duration(d.durationMs)],
      ["Tokens out", count(u.outputTokens)],
      ["Thinking", u.thinkingTokens ? count(u.thinkingTokens) : null],
      ["Web searches", u.searches || null],
      ["Cost", dollars(d.costUsd)],
      ["Error", d.error],
    ])];
    if (d.response.thoughts) out.push(card("Thinking summary", d.response.thoughts, { role: "model", open: false }));
    for (const c of d.response.toolCalls) out.push(card(`Calls ${c.name}`, pretty(c.args), { role: "call", format: "json", note: "Arguments the model chose, sent to the tool as JSON" }));
    if (d.response.webQueries.length) out.push(card("Web searches it ran", d.response.webQueries.join("\n"), { role: "web", format: "text" }));
    if (d.response.text) out.push(card("Text it wrote", d.response.text, { role: "model", note: "Streamed to the user as Markdown" }));
    if (d.response.sources.length) out.push(card("Sources", d.response.sources.map((s) => `${s.title}\n  ${s.url}`).join("\n"), { role: "web", format: "text", open: false }));
    if (out.length === 1) out.push(make("p", "hint", d.error ? "No response: the call failed." : "The response had no text and no tool calls."));
    return out;
  };

  const toolsTab = (): HTMLElement[] => {
    if (!d.request.tools.length) return [make("p", "hint", "No tools were offered on this call.")];
    return d.request.tools.map((t) =>
      card(t.name, [t.description ?? "", t.parameters ? pretty(t.parameters) : ""].filter(Boolean).join("\n\n") || "(provider built-in, no schema)", { role: t.parameters ? "fn" : "builtin", open: false }),
    );
  };

  const rawTab = (): HTMLElement[] => {
    const actions = make("div", "row-actions");
    actions.append(copyButton("Copy request", d.raw.request), copyButton("Copy response", d.raw.response));
    return [
      actions,
      card("Request body", pretty(d.raw.request), { format: "json", open: false, note: `Exactly what was sent to ${d.provider}` }),
      card("Response body", pretty(d.raw.response), { format: "json", open: false }),
      card("Settings", pretty(d.request.settings), { format: "json" }),
    ];
  };

  return [
    tabs([["Context window", windowTab], ["Messages", messagesTab], ["Response", responseTab], ["Tools", toolsTab], ["Raw", rawTab]]),
  ];
}

/** Splits the application context into its tagged sections, each with the sentence that introduces it. */
function contextSections(context: string): { title: string; lead: string; text: string }[] {
  const out: { title: string; lead: string; text: string }[] = [];
  const lines = context.split("\n");
  let lead: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^<([a-z_]+)>$/);
    if (!open) { lead.push(lines[i]); continue; }
    const close = lines.indexOf(`</${open[1]}>`, i + 1);
    const end = close < 0 ? lines.length - 1 : close;
    const intro = lead.length > 1 || (lead.length === 1 && !/^Current time/.test(lead[0])) ? lead.pop() ?? "" : "";
    if (lead.length) out.push({ title: "preamble", lead: "", text: lead.join("\n") });
    out.push({ title: open[1], lead: intro, text: lines.slice(i, end + 1).join("\n") });
    lead = [];
    i = end;
  }
  if (lead.join("").trim()) out.push({ title: "preamble", lead: "", text: lead.join("\n") });
  return out;
}

function promptInspector(d: Extract<Detail, { kind: "prompt" }>): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (d.budget) {
    const b = d.budget;
    const rows: { part: Part; tokens: number }[] = [
      { part: "system", tokens: b.system },
      { part: "tools", tokens: b.tools },
      { part: "context", tokens: b.context },
      { part: "history", tokens: b.history },
      { part: "message", tokens: b.message },
    ];
    const stats = make("div", "stats");
    for (const [label, value, hint] of [
      ["First request", `≈${k(b.total)}`, `${Math.round((b.total / b.window) * 100)}% of window`],
      ["Compacts at", k(b.compactAt), `window − ${k(b.reserve)} reserve`],
      ["Window", k(b.window), "Mino's own limit"],
      ["Before compaction", b.before > b.total ? `≈${k(b.before)}` : "—", b.before > b.total ? "earlier turns were summarized" : "nothing folded"],
    ] as [string, string, string][]) {
      const s = make("div", "stat");
      s.append(make("span", "mono", label), make("strong", "", value), make("small", "", hint));
      stats.append(s);
    }
    out.push(stats, composition(rows, b.window, [{ at: b.compactAt, label: `compact at ${k(b.compactAt)}` }]));
  } else {
    out.push(kv([["Past turns replayed", d.historyTurns], ["Context size", sizeLabel(d.context)]]));
  }
  out.push(make("h4", "sub mono", "Application context, by section"));
  for (const s of contextSections(d.context)) {
    out.push(card(s.title === "preamble" ? "Time and preamble" : `<${s.title}>`, s.text, { role: "context", note: s.lead || undefined }));
  }
  return out;
}

function inspector(span: SpanView, trace: TraceView): HTMLElement[] {
  const d = span.detail;
  const kind = kindOf(span);
  const head = make("div", "insp-head");
  head.append(make("span", `kind k-${kind}`, KIND_LABEL[kind]), make("h3", "", spanLabel(span)));
  const where = d?.kind === "llm" ? `${d.provider} · ` : "";
  const timing = make("span", "mono insp-time", `${where}+${seconds(span.startMs)} · ${duration(span.durationMs)}`);
  head.append(timing);
  const attrs = Object.entries(span.attributes);
  const chips = make("div", "attrs");
  for (const [key, v] of attrs) {
    const c = make("span", "attr mono");
    c.append(make("b", "", key), document.createTextNode(String(v)));
    chips.append(c);
  }
  const body: HTMLElement[] = [head];
  if (attrs.length) body.push(chips);
  const budget = (trace.spans ?? []).find((s) => s.detail?.kind === "prompt")?.detail as Extract<Detail, { kind: "prompt" }> | undefined;
  if (!d) body.push(make("p", "hint", span.name === "compact" ? "Folded earlier turns into a summary before this reply. The small model's call is the “compact” LLM step." : "No payload was recorded for this step."));
  else if (d.kind === "llm") body.push(...llmInspector(d, budget?.budget ?? null));
  else if (d.kind === "prompt") body.push(...promptInspector(d));
  else if (d.kind === "tool") {
    body.push(
      kv([["Server", d.server], ["Tool", d.tool], ["Returned to model as", "a function result in the next round"]]),
      card("Input · arguments", pretty(d.arguments), { role: "call", format: "json" }),
      card("Output · result", d.result, { role: "tool", note: "Cut to GUARD_MAX_TOOL_RESULT_CHARS before it reaches the model" }),
    );
  } else if (d.kind === "history") {
    body.push(
      card("Input · query", pretty(d.query), { role: "call", format: "json" }),
      card("Output · past turns", d.result, { role: "tool", note: "Local SQLite search over saved turns; result returned to the model as data" }),
    );
  } else if (d.kind === "web_search") {
    body.push(kv([["Query", d.query]]), make("p", "hint", "Run by the provider's built-in search. Its results reach the model inside the provider, and come back as the next round's sources."));
  }
  return body;
}

// ---- Page ------------------------------------------------------------------

function renderSummary(traces: TraceView[]): void {
  const firsts = traces.flatMap((t) => (t.firstTokenMs === null ? [] : [t.firstTokenMs]));
  const items: [string, string][] = [
    ["Replies", String(traces.length)],
    ["p50 first text", seconds(median(firsts))],
    ["p50 total", seconds(median(traces.map((t) => t.totalMs)))],
    ["Tokens in", k(traces.reduce((n, t) => n + t.inputTokens, 0))],
    ["Spent", dollars(traces.reduce((n, t) => n + t.costUsd, 0))],
  ];
  $("summary").replaceChildren(...items.map(([label, value]) => {
    const box = make("div", "metric");
    box.append(make("span", "mono", label), make("strong", "", value));
    return box;
  }));
}

function renderList(traces: TraceView[]): void {
  const list = $("list");
  if (!traces.length) {
    list.replaceChildren(make("p", "hint pad", "No traces yet. Ask Mino something and each reply appears here."));
    return;
  }
  list.replaceChildren(...traces.map((t) => {
    const item = make("button", "trace-item");
    item.type = "button";
    item.dataset.id = t.id;
    const top = make("div", "ti-top");
    top.append(make("span", `dot s-${t.status}`), make("span", "ti-q", t.question));
    const meta = make("div", "ti-meta mono");
    meta.textContent = [when.format(t.startedAt), seconds(t.totalMs), dollars(t.costUsd)].join(" · ");
    const tags = make("div", "ti-tags mono");
    const parts: string[] = [];
    if (t.llmCalls !== undefined) parts.push(`${t.llmCalls} llm`);
    if (t.toolCalls) parts.push(`${t.toolCalls} tool`);
    if (t.historyCalls) parts.push(`${t.historyCalls} mem`);
    if (t.webSearches) parts.push(`${t.webSearches} web`);
    tags.textContent = [t.model, ...parts].join(" · ");
    item.append(top, meta, tags);
    item.addEventListener("click", () => {
      history.replaceState(null, "", "#" + t.id);
      show(t.id);
    });
    return item;
  }));
}

let showGen = 0;
async function show(id: string): Promise<void> {
  const gen = ++showGen;
  document.querySelectorAll(".trace-item").forEach((r) => r.classList.toggle("open", (r as HTMLElement).dataset.id === id));
  let trace: TraceView;
  try { trace = await (await fetch(`/api/trace?id=${encodeURIComponent(id)}`)).json(); } catch { return; }
  if (gen !== showGen) return;
  const detail = $("detail");
  detail.hidden = false;

  // Older traces also have "model" and "title" rows that wrap the same calls the "llm ·" rows show.
  const detailed = (trace.spans ?? []).some((s) => s.name.startsWith("llm · "));
  const spans = (trace.spans ?? []).filter((s) => !(detailed && (s.name === "model" || s.name === "title")));
  // Steps that end after the reply (the chat summary) widen the scale, so every bar stays inside its track.
  const total = Math.max(trace.totalMs, ...spans.map((s) => s.startMs + s.durationMs), 1);

  const head = make("header", "d-head");
  const title = make("div", "d-title");
  title.append(make("span", `chip ${trace.status === "ok" ? "good" : "bad"}`, trace.status.replace("_", " ")), make("h2", "", trace.question));
  const ids = make("div", "d-ids mono", `${when.format(trace.startedAt)} · chat ${trace.threadId.slice(0, 8)} · trace ${trace.id.slice(0, 8)}`);
  head.append(title, ids);

  const metrics = make("div", "d-metrics");
  for (const [label, value] of [
    ["Model", trace.model],
    ["First text", seconds(trace.firstTokenMs)],
    ["Total", seconds(trace.totalMs)],
    ["Tokens in", count(trace.inputTokens)],
    ["Tokens out", count(trace.outputTokens)],
    ["LLM calls", trace.llmCalls === undefined ? "—" : String(trace.llmCalls)],
    ["Tool · mem · web", `${trace.toolCalls ?? 0} · ${trace.historyCalls} · ${trace.webSearches}`],
    ["Cost", dollars(trace.costUsd)],
  ] as [string, string][]) {
    const m = make("div", "metric");
    m.append(make("span", "mono", label), make("strong", "", value));
    metrics.append(m);
  }

  // The waterfall: one row per step on a shared time axis, with the moment the first text reached the user.
  const fall = make("div", "fall");
  const axis = make("div", "fall-axis mono");
  const step = [100, 250, 500, 1000, 2000, 5000, 10_000, 20_000, 60_000].find((s) => total / s <= 6) ?? 120_000;
  for (let t = 0; t <= total; t += step) {
    const tick = make("span", "", seconds(t));
    tick.style.left = `${(t / total) * 100}%`;
    axis.append(tick);
  }
  const axisRow = make("div", "fall-row fall-axis-row");
  axisRow.append(make("span"), make("span"), axis, make("span"));
  fall.append(axisRow);
  const insp = make("section", "insp");
  const rows = spans.map((span) => {
    const kind = kindOf(span);
    const row = make("button", `fall-row k-${kind}`);
    row.type = "button";
    const name = make("span", "fall-name");
    name.append(make("span", "fall-label", spanLabel(span)), make("span", "fall-hint mono", spanHint(span)));
    const track = make("span", "fall-track");
    for (let t = 0; t <= total; t += step) {
      const grid = make("i", "fall-grid");
      grid.style.left = `${(t / total) * 100}%`;
      track.append(grid);
    }
    if (trace.firstTokenMs !== null) {
      const first = make("i", "fall-first");
      first.style.left = `${(trace.firstTokenMs / total) * 100}%`;
      track.append(first);
    }
    const bar = make("i", span.durationMs ? "fall-bar" : "fall-bar point");
    bar.style.left = `${(span.startMs / total) * 100}%`;
    if (span.durationMs) bar.style.width = `${Math.max((span.durationMs / total) * 100, 0.4)}%`;
    track.append(bar);
    row.append(make("span", `kind k-${kind}`, KIND_LABEL[kind]), name, track, make("span", "fall-dur mono", span.durationMs ? duration(span.durationMs) : "·"));
    row.addEventListener("click", () => {
      fall.querySelectorAll(".fall-row.on").forEach((r) => r.classList.remove("on"));
      row.classList.add("on");
      insp.replaceChildren(...inspector(span, trace));
    });
    return row;
  });
  fall.append(...rows);

  const legend = make("div", "legend mono");
  legend.append(make("span", "lg-first", "first text " + seconds(trace.firstTokenMs)));
  for (const kind of new Set(spans.map(kindOf))) {
    const l = make("span");
    l.append(make("span", `kind k-${kind}`, KIND_LABEL[kind]));
    legend.append(l);
  }

  detail.replaceChildren(head, metrics, make("h4", "sub mono", "Waterfall · click a step"), fall, legend, insp);
  // Opens the first answering call: it shows the whole context window of the reply.
  const firstLlm = spans.findIndex((s) => s.detail?.kind === "llm" && s.detail.purpose === "answer");
  const firstPrompt = spans.findIndex((s) => s.detail?.kind === "prompt");
  rows[firstLlm >= 0 ? firstLlm : firstPrompt >= 0 ? firstPrompt : 0]?.click();
}

(async () => {
  try {
    const traces: TraceView[] = await (await fetch("/api/traces")).json();
    renderSummary(traces);
    renderList(traces);
    const linked = location.hash.slice(1);
    const first = traces.find((t) => t.id === linked) ?? traces[0];
    if (first) show(first.id);
  } catch {
    $("summary").replaceChildren(make("p", "warn", "Could not reach the server. Is it still running?"));
  }
})();

export {};
