// @ts-check
/** Terminal, Markdown and HTML views of the same footprints. */
import { homedir } from "node:os";
import { basename } from "node:path";
import { CATEGORIES } from "./effects.mjs";
import { AGENT_NAMES } from "./logs.mjs";
import { redact } from "./redact.mjs";
import { quote } from "./shell.mjs";

/**
 * @typedef {import("./ledger.mjs").Footprint} Footprint
 * @typedef {import("./effects.mjs").Category} Category
 * @typedef {{ sessions: number, days: number | null, actions: number, cleaned: number, agents: Record<string, number>, checked: boolean, unread: number }} Meta
 * @typedef {{ cat: Category, title: string, state: Footprint["state"], when: string, agent: string, project: string,
 *   prompt: string, note: string, undo: string, times: number, sure: boolean, command: string, session: string }} Row
 */

const ORDER = /** @type {Category[]} */ (["running", "packages", "config", "files", "deleted", "remote"]);
const day = (/** @type {number} */ t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** @param {Footprint[]} fps @param {{ prompts?: boolean, home?: string }} [o] @returns {Row[]} safe to print */
export function toRows(fps, { prompts = true, home = homedir() } = {}) {
  const safe = (/** @type {string} */ s, n = 400) => { const r = redact(s, home).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim(); return r.length > n ? `${r.slice(0, n - 1)}…` : r; };
  return fps.map((f) => ({
    cat: f.cat, title: safe(f.title + (f.pid ? `  (pid ${f.pid})` : "")), state: f.state, when: day(f.lastTs), agent: AGENT_NAMES[f.agent],
    project: f.project ? safe(basename(f.project)) : "", prompt: prompts ? safe(f.prompt, 140) : "", note: safe(f.note ?? ""),
    undo: f.state === "here" && f.undo ? undoLine(f.undo) : "", times: f.times, sure: f.sure, command: safe(f.command), session: f.session,
  }));
}

/** @param {string[]} argv */
const undoLine = (argv) => argv.map(quote).join(" ");

/** @param {Row[]} rows @returns {[Category, Row[]][]} */
const grouped = (rows) => /** @type {[Category, Row[]][]} */ (ORDER.map((c) => [c, rows.filter((r) => r.cat === c)])).filter(([, r]) => r.length);

/** Rows worth showing first: what is here now, and what left. @param {Row[]} rows */
export function partition(rows) {
  return {
    now: rows.filter((r) => r.state === "here" || r.state === "remote"),
    unknown: rows.filter((r) => r.state === "unknown"),
    gone: rows.filter((r) => r.state === "gone"),
  };
}

/** @param {Meta} m */
const headline = (m) => `${m.sessions} session${m.sessions === 1 ? "" : "s"}${m.days ? `, last ${m.days} days` : ""} (${Object.entries(m.agents).map(([a, n]) => `${a} ${n}`).join(", ") || "none"}), ${m.actions.toLocaleString("en-US")} actions`;

/** @param {Row[]} rows */
export function summary(rows) {
  const { now, unknown, gone } = partition(rows);
  const here = now.filter((r) => r.state === "here").length;
  return { here, remote: now.length - here, unknown: unknown.length, gone: gone.length };
}

/** Three or more files in one folder become one line. @param {Row[]} rows @returns {Row[]} */
function foldFolders(rows) {
  const folder = (/** @type {Row} */ r) => (/^(files|deleted|config)$/.test(r.cat) && /^[~/][^(]*\/[^/]+$/.test(r.title) ? r.title.replace(/\/[^/]+$/, "") : null);
  /** @type {Map<string, Row[]>} */
  const by = new Map();
  for (const r of rows) { const d = folder(r); if (d) by.set(d, [...(by.get(d) ?? []), r]); }
  /** @type {Row[]} */
  const out = [];
  for (const r of rows) {
    const mates = by.get(folder(r) ?? "") ?? [];
    if (mates.length < 3) out.push(r);
    else if (mates[0] === r) out.push({ ...r, title: `${folder(r)}/  (${mates.length} files)`, note: "", times: 1 });
  }
  return out;
}

/** @param {Row[]} rows @param {Meta} meta @param {{ full?: boolean, color?: boolean }} [o] */
export function renderText(rows, meta, { full = false, color = false } = {}) {
  const b = (/** @type {string} */ s) => (color ? `\u001b[1m${s}\u001b[0m` : s);
  const dim = (/** @type {string} */ s) => (color ? `\u001b[2m${s}\u001b[0m` : s);
  const { now, unknown, gone } = partition(rows);
  const n = summary(rows);
  const out = [`${b("muddy-boots")} · ${headline(meta)}`, ""];
  const max = full ? Infinity : 8;
  const list = (/** @type {Row[]} */ rs, /** @type {boolean} */ head) => {
    for (const [cat, items] of grouped(rs)) {
      if (head) out.push(b(`${CATEGORIES[cat].toUpperCase()} (${items.length})`));
      let last = "";
      for (const r of (full ? items : foldFolders(items)).slice(0, max)) {
        out.push(`  ${r.title}${r.times > 1 ? dim(`  ×${r.times}`) : ""}${r.sure ? "" : dim("  (the command reported an error)")}`);
        out.push(dim(`      ${[r.when, r.agent, r.project].filter(Boolean).join(" · ")}${r.note ? ` · ${r.note}` : ""}`));
        if (r.prompt && r.prompt !== last) out.push(dim(`      you asked: "${r.prompt.length > 90 ? `${r.prompt.slice(0, 89)}…` : r.prompt}"`));
        last = r.prompt;
      }
      const more = (full ? items : foldFolders(items)).length - max;
      if (more > 0) out.push(dim(`  … ${more} more (--full)`));
      out.push("");
    }
  };
  list(now, true);
  if (unknown.length) { out.push(b(`${meta.checked ? "COULD NOT CHECK" : "NOT CHECKED"} (${unknown.length})`)); list(unknown, false); }
  if (!rows.length) out.push("No footprints outside your projects. Clean boots.", "");
  if (gone.length || meta.cleaned) out.push(dim(`Already gone: ${gone.length}. Cleaned up by the agent itself: ${meta.cleaned}.`));
  if (meta.unread) out.push(dim(`${meta.unread} log lines could not be read.`));
  out.push(`${n.here} still here · ${n.remote} left your machine${n.here ? "  → `boots plan` lists the undo commands" : ""}`);
  return out.join("\n");
}

/** Commands to undo what is still here. Printed, never run. @param {Row[]} rows */
export function renderPlan(rows) {
  const here = partition(rows).now.filter((r) => r.state === "here");
  const can = here.filter((r) => r.undo), byHand = here.filter((r) => !r.undo && r.cat !== "deleted");
  const out = ["# Undo plan from muddy-boots. Nothing has been run.", "# Read each line, then run only the ones you want.", ""];
  for (const [cat, items] of grouped(can)) {
    out.push(`# ${CATEGORIES[cat]}`);
    for (const r of items) out.push(`# ${r.title} · ${r.when} · ${r.agent}${r.note ? ` · ${r.note}` : ""}`, r.undo);
    out.push("");
  }
  if (byHand.length) out.push("# By hand", ...byHand.map((r) => `# ${r.title}${r.note ? `: ${r.note}` : ""}`), "");
  if (!here.length) out.push("# Nothing to undo.");
  return out.join("\n");
}

/** @param {Row[]} rows @param {Meta} meta */
export function renderMarkdown(rows, meta) {
  const esc = (/** @type {string} */ s) => s.replace(/([\\`*_[\]<>|])/g, "\\$1");
  const { now, unknown, gone } = partition(rows);
  const out = ["# What my agents left outside the repo", "", headline(meta), ""];
  for (const [cat, items] of [...grouped(now), ...(unknown.length ? [/** @type {[string, Row[]]} */ (["unknown", unknown])] : [])]) {
    out.push(`## ${cat === "unknown" ? "Could not check" : CATEGORIES[/** @type {Category} */ (cat)]} (${items.length})`, "");
    for (const r of items) out.push(`- **${esc(r.title)}**${r.times > 1 ? ` ×${r.times}` : ""} · ${r.when} · ${r.agent}${r.project ? ` · ${esc(r.project)}` : ""}${r.sure ? "" : " · the command reported an error"}${r.note ? ` · ${esc(r.note)}` : ""}`);
    out.push("");
  }
  out.push(`Already gone: ${gone.length}. Cleaned up by the agent itself: ${meta.cleaned}.`, "");
  return out.join("\n");
}

const h = (/** @type {string} */ s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One self-contained file: no scripts, no requests. @param {Row[]} rows @param {Meta} meta */
export function renderHtml(rows, meta) {
  const { now, unknown, gone } = partition(rows);
  const n = summary(rows);
  const item = (/** @type {Row} */ r) => `<li><div class="t">${h(r.title)}${r.times > 1 ? ` <span class="x">×${r.times}</span>` : ""}</div>
<div class="m">${h([r.when, r.agent, r.project].filter(Boolean).join(" · "))}${r.sure ? "" : " · the command reported an error"}</div>${r.note ? `<div class="m">${h(r.note)}</div>` : ""}${r.prompt ? `<div class="q">You asked: “${h(r.prompt)}”</div>` : ""}
<details><summary>Command${r.undo ? " and undo" : ""}</summary><pre>${h(r.command)}</pre>${r.undo ? `<p class="m">To undo:</p><pre>${h(r.undo)}</pre>` : ""}</details></li>`;
  const section = (/** @type {string} */ id, /** @type {string} */ title, /** @type {Row[]} */ items) => `<section id="${id}"><h2>${h(title)} <span>${items.length}</span></h2><ul>${items.map(item).join("\n")}</ul></section>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Muddy boots report</title><style>
:root{color-scheme:light dark;--bg:#f6f5f1;--fg:#23211d;--soft:#6b665c;--line:#d9d5ca;--card:#fffefb;--mud:#8a5a2b}
@media(prefers-color-scheme:dark){:root{--bg:#1b1a17;--fg:#ebe7de;--soft:#a39d90;--line:#3a372f;--card:#24221e;--mud:#d39a5f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:52rem;margin:0 auto;padding:3rem 1.25rem}h1{font-size:2rem;line-height:1.15;margin:0 0 .5rem;text-wrap:balance}
.m{color:var(--soft);font-size:.875rem}.sum{display:flex;flex-wrap:wrap;gap:.5rem 2.5rem;margin:1.75rem 0;padding:0}
.sum b{display:block;font-size:2rem;line-height:1.1;color:var(--mud);font-variant-numeric:tabular-nums}
h2{font-size:1.125rem;margin:2.5rem 0 .75rem}h2 span{color:var(--soft);font-weight:400}
ul{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:8px}
li{padding:.875rem 1rem;border-top:1px solid var(--line)}li:first-child{border-top:0}
.t,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9rem;overflow-wrap:anywhere}.t{font-weight:600}.x{color:var(--soft);font-weight:400}
.q{margin-top:.25rem;font-size:.9rem;overflow-wrap:anywhere}details{margin-top:.375rem;font-size:.875rem}summary{cursor:pointer;color:var(--mud)}
pre{white-space:pre-wrap;margin:.5rem 0;padding:.625rem .75rem;background:var(--bg);border-radius:6px}
</style></head><body><main>
<h1>What my agents left outside the repo</h1><div class="m">${h(headline(meta))}</div>
<div class="sum"><div><b>${n.here}</b>still here</div><div><b>${n.remote}</b>left the machine</div><div><b>${n.unknown}</b>could not check</div><div><b>${n.gone + meta.cleaned}</b>already gone</div></div>
${grouped(now).map(([c, items]) => section(c, CATEGORIES[c], items)).join("\n")}
${unknown.length ? section("unknown", "Could not check", unknown) : ""}
${gone.length ? section("gone", "Already gone", gone) : ""}
${rows.length ? "" : "<p>No footprints outside the projects. Clean boots.</p>"}
<p class="m">Made with muddy-boots from local session logs. Known secret formats are masked; read it before you share it.</p>
</main></body></html>
`;
}
