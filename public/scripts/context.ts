// The context meter: how much of the prompt window the next message would start with, and when the chat is compacted.
interface ContextUsage {
  usedTokens: number;
  compactAtTokens: number;
  windowTokens: number;
  reserveTokens: number;
  parts: { system: number; tools: number; context: number; history: number };
  turns: number;
  compactions: number;
}

const ctxButton = $<HTMLButtonElement>("ctx");
const ctxPop = $("ctx-pop");
const RING = 2 * Math.PI * 8;
let ctxGen = 0;
let ctxShown: ContextUsage | null = null;

const kTokens = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** After the current view finishes switching, so the meter reads the chat that is now shown. */
const refreshContextSoon = () => { setTimeout(refreshContext); };

async function refreshContext(): Promise<void> {
  const gen = ++ctxGen;
  const query = new URLSearchParams({ tz: timezone, temporary: temporary ? "1" : "0" });
  if (threadId && !document.body.classList.contains("is-empty")) query.set("threadId", threadId);
  let usage: ContextUsage;
  try {
    const res = await fetch("/api/context?" + query);
    if (!res.ok) return;
    usage = await res.json();
  } catch { return; }
  if (gen !== ctxGen) return;
  showContext(usage);
}

function showContext(u: ContextUsage): void {
  ctxShown = u;
  // 100% is the point where the chat is compacted, which is what the user can act on.
  const share = Math.min(1, u.usedTokens / u.compactAtTokens);
  const pct = Math.round(share * 100);
  $("ctx-fill").style.strokeDashoffset = String(RING * (1 - share));
  ctxButton.hidden = !configured;
  ctxButton.dataset.level = share >= 0.9 ? "high" : share >= 0.6 ? "mid" : "low";
  const label = `Context ${pct}% full: about ${kTokens(u.usedTokens)} of ${kTokens(u.compactAtTokens)} tokens before earlier messages are summarized`;
  ctxButton.setAttribute("aria-label", label);
  ctxButton.title = label;
  if (!ctxPop.hidden) renderContextPop();
}

function renderContextPop(): void {
  const u = ctxShown;
  if (!u) return;
  const rows: [string, number, string][] = [
    ["System prompt", u.parts.system, "sys"],
    ["Tool definitions", u.parts.tools, "tools"],
    ["Memory and time", u.parts.context, "mem"],
    [`This chat · ${u.turns} ${u.turns === 1 ? "turn" : "turns"}`, u.parts.history, "chat"],
  ];
  const free = Math.max(0, u.compactAtTokens - u.usedTokens);
  const bar = el("div", "ctx-bar");
  for (const [, n, kind] of rows) {
    const seg = el("i", "seg-" + kind);
    seg.style.flexGrow = String(n);
    bar.append(seg);
  }
  const rest = el("i", "seg-free");
  rest.style.flexGrow = String(free);
  bar.append(rest);
  const reserve = el("i", "seg-reserve");
  reserve.style.flexGrow = String(u.reserveTokens);
  bar.append(reserve);

  const head = el("div", "ctx-head");
  head.append(el("span", "mono", "Context"), el("span", "ctx-total", `${kTokens(u.usedTokens)} / ${kTokens(u.windowTokens)}`));
  const list = el("dl", "ctx-rows");
  for (const [name, n, kind] of [...rows, ["Free before summary", free, "free"] as [string, number, string], ["Kept for tools and answer", u.reserveTokens, "reserve"] as [string, number, string]]) {
    const dt = el("dt");
    dt.append(el("i", "seg-" + kind), document.createTextNode(name));
    list.append(dt, el("dd", "", kTokens(n)));
  }
  const note = el(
    "p",
    "ctx-note",
    u.usedTokens >= u.compactAtTokens
      ? "Earlier messages will be summarized when you send your next one. Search still finds their exact words."
      : `At ${kTokens(u.compactAtTokens)} tokens, earlier messages are summarized and the newest kept in full.` +
          (u.compactions ? ` Summarized ${u.compactions === 1 ? "once" : u.compactions + " times"} so far.` : ""),
  );
  const est = el("p", "ctx-note mono", "Estimated · tool results add more during a reply");
  ctxPop.replaceChildren(head, bar, list, note, est);
}

function setContextOpen(open: boolean): void {
  ctxPop.hidden = !open;
  ctxButton.setAttribute("aria-expanded", String(open));
  if (open) { renderContextPop(); refreshContext(); }
}

ctxButton.addEventListener("click", () => setContextOpen(ctxPop.hidden));
document.addEventListener("click", (e) => { if (!ctxPop.hidden && !$("ctx-wrap").contains(e.target as Node)) setContextOpen(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ctxPop.hidden) { setContextOpen(false); ctxButton.focus(); } });
