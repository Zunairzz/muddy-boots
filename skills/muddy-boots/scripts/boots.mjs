#!/usr/bin/env node
// @ts-check
/**
 * muddy-boots: what did your coding agents leave behind outside the repo?
 *
 *   node boots.mjs [scan]    what is still here, and what left your machine
 *   node boots.mjs plan      undo commands for what is still here (printed, never run)
 *   node boots.mjs sessions  the session logs it can see
 *
 * Reads the logs agents already keep. Zero dependencies. Node 18+.
 */
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { projectRoot } from "./lib/effects.mjs";
import { buildLedger } from "./lib/ledger.mjs";
import { AGENT_NAMES, findSessions, guessAgent, readSession } from "./lib/logs.mjs";
import { makeProber } from "./lib/probe.mjs";
import { renderHtml, renderMarkdown, renderPlan, renderText, summary, toRows } from "./lib/report.mjs";

export const EXIT = { OK: 0, FOUND: 1, USAGE: 2, NO_LOGS: 3 };

const HELP = `muddy-boots: what did your coding agents leave behind outside the repo?

Usage: boots [scan | plan | sessions] [options]

  scan       what is still here, and what left your machine (default)
  plan       undo commands for what is still here; printed, never run
  sessions   the session logs it can see

Options
  --days N          look back N days (default 30; 0 = everything)
  --session ID      one session: an id, the start of an id, "latest", or a log file
  --here            only sessions started in this project
  --agent NAME      claude, codex, cursor or gemini (repeatable)
  --only LIST       running,packages,config,files,deleted,remote
  --full            show every item
  --no-check        skip looking at the machine; report from logs only
  --no-prompts      leave your prompts out of the output
  --html FILE       write a self-contained page
  --md FILE         write Markdown
  --json            machine-readable output
  --fail-on-found   exit 1 when something is still here
  -h, --help        this text
`;

/** @param {string} msg @returns {never} */
function usage(msg) { throw Object.assign(new Error(msg), { usage: true }); }

/** @param {string[]} argv */
export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        days: { type: "string" }, session: { type: "string" }, here: { type: "boolean" }, agent: { type: "string", multiple: true }, only: { type: "string" },
        full: { type: "boolean" }, "no-check": { type: "boolean" }, "no-prompts": { type: "boolean" }, html: { type: "string" }, md: { type: "string" },
        json: { type: "boolean" }, "fail-on-found": { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) { usage(/** @type {Error} */ (e).message); }
  const { values: v, positionals } = parsed;
  if (v.help) { console.log(HELP); return EXIT.OK; }
  const cmd = positionals[0] ?? "scan";
  if (!["scan", "plan", "sessions"].includes(cmd) || positionals.length > 1) usage(`unknown command: ${positionals.join(" ")}`);
  const days = v.session && v.days === undefined ? 0 : Number(v.days ?? 30);
  if (!Number.isFinite(days) || days < 0) usage("--days needs a number, 0 or more");
  const agents = /** @type {import("./lib/logs.mjs").Agent[]} */ (v.agent ?? []);
  for (const a of agents) if (!(a in AGENT_NAMES)) usage(`unknown agent: ${a}`);
  const only = v.only?.split(",").map((s) => s.trim());
  const cats = ["running", "packages", "config", "files", "deleted", "remote"];
  for (const o of only ?? []) if (!cats.includes(o)) usage(`unknown category: ${o} (use ${cats.join(", ")})`);

  const since = days ? Date.now() - days * 86400000 : 0;
  let files;
  if (v.session && existsSync(v.session)) {
    files = [{ agent: guessAgent(v.session), id: basename(v.session).replace(/\.jsonl?$/, ""), file: resolve(v.session), mtime: statSync(v.session).mtimeMs }];
  } else {
    files = findSessions({ since, agents });
    // A session's subagent logs sit in a folder named after it.
    const want = v.session === "latest" ? files[0]?.id : v.session;
    if (want) files = files.filter((f) => f.id.startsWith(want) || (f.agent === "codex" && f.id.includes(want)) || f.file.includes(`/${want}`));
  }
  if (!files.length) {
    console.error(v.session ? `No session matches "${v.session}". Try \`boots sessions\`.` : "No agent session logs found. Looked for Claude Code, Codex, Cursor and Gemini CLI.");
    return EXIT.NO_LOGS;
  }
  let sessions = [];
  for (const f of files) sessions.push(await readSession(f));
  if (v.here) {
    const root = projectRoot(realpathSync(process.cwd()));
    sessions = sessions.filter((s) => s.cwd && projectRoot(s.cwd) === root);
  }

  if (cmd === "sessions") {
    const list = sessions.map((s) => ({ id: s.id, agent: s.agent, cwd: s.cwd, start: new Date(s.start).toISOString(), actions: s.actions.length }));
    console.log(v.json ? JSON.stringify(list, null, 2) : list.map((s) => `${s.start.slice(0, 16).replace("T", " ")}  ${AGENT_NAMES[s.agent].padEnd(11)}  ${String(s.actions).padStart(5)} actions  ${s.id}  ${s.cwd?.replace(homedir(), "~") ?? ""}`).join("\n"));
    return EXIT.OK;
  }

  // Old actions in a long-running log are outside the window too.
  if (since) for (const s of sessions) s.actions = s.actions.filter((a) => a.ts >= since);
  sessions = sessions.filter((s) => s.actions.length || !since);
  const { footprints, actions, cleaned } = buildLedger(sessions, { probe: v["no-check"] ? null : makeProber() });
  const rows = toRows(only ? footprints.filter((f) => only.includes(f.cat)) : footprints, { prompts: !v["no-prompts"] });
  /** @type {Record<string, number>} */
  const byAgent = {};
  for (const s of sessions) byAgent[AGENT_NAMES[s.agent]] = (byAgent[AGENT_NAMES[s.agent]] ?? 0) + 1;
  const meta = { sessions: sessions.length, days: days || null, actions, cleaned, agents: byAgent, checked: !v["no-check"], unread: sessions.reduce((n, s) => n + s.unread, 0) };

  if (v.html) { writeFileSync(v.html, renderHtml(rows, meta)); console.error(`Wrote ${v.html}`); }
  if (v.md) { writeFileSync(v.md, renderMarkdown(rows, meta)); console.error(`Wrote ${v.md}`); }
  if (v.json) console.log(JSON.stringify({ meta, summary: summary(rows), footprints: rows }, null, 2));
  else if (cmd === "plan") console.log(renderPlan(rows));
  else if (!v.html && !v.md) console.log(renderText(rows, meta, { full: v.full, color: !!process.stdout.isTTY && !process.env.NO_COLOR }));
  return v["fail-on-found"] && summary(rows).here ? EXIT.FOUND : EXIT.OK;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e.usage ? `${e.message}\nRun with --help for usage.` : `muddy-boots failed: ${e.message}`);
    process.exitCode = e.usage ? EXIT.USAGE : 1;
  });
}
