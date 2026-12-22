// Prints the README demo from the fictional logs in test/fixtures, with a made-up machine.
// node test/demo.mjs [out.html]
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildLedger } from "../skills/muddy-boots/scripts/lib/ledger.mjs";
import { readSession } from "../skills/muddy-boots/scripts/lib/logs.mjs";
import { renderHtml, renderPlan, renderText, toRows } from "../skills/muddy-boots/scripts/lib/report.mjs";

const files = /** @type {const} */ ([["claude", "claude.jsonl"], ["codex", "codex.jsonl"], ["cursor", "cursor.jsonl"], ["gemini", "gemini.json"]]);
const sessions = await Promise.all(files.map(([agent, f]) => readSession({ agent, id: agent, file: fileURLToPath(new URL(`fixtures/${f}`, import.meta.url)), mtime: Date.parse("2026-11-05T12:00:00Z") })));
const home = "/home/dev";
const { footprints, actions, cleaned } = buildLedger(sessions, { home, exists: () => false, probe: (p) => ({ state: p?.[1] === "eslint" ? "gone" : "here" }) });
const rows = toRows(footprints, { home });
const meta = { sessions: 4, days: 30, actions, cleaned, agents: { "Claude Code": 1, Codex: 1, Cursor: 1, "Gemini CLI": 1 }, checked: true, unread: 0 };
if (process.argv[2]) writeFileSync(process.argv[2], renderHtml(rows, meta));
else console.log(`${renderText(rows, meta)}\n\n--- plan ---\n${renderPlan(rows)}`);
