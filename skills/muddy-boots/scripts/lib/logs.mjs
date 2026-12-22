// @ts-check
/**
 * Finds the session logs coding agents already keep on disk and turns each one
 * into a flat list of actions (shell commands, file writes, connector calls).
 */
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

/**
 * @typedef {"claude" | "codex" | "cursor" | "gemini"} Agent
 * @typedef {"ok" | "error" | "blocked" | "unknown"} Outcome
 *   error: it ran and failed (part of it may have worked). blocked: it never ran.
 * @typedef {{ id: string, type: "shell" | "write" | "edit" | "delete" | "tool", ts: number, cwd: string | null,
 *   prompt: string, outcome: Outcome, output: string, command?: string, background?: boolean,
 *   path?: string, created?: boolean, tool?: string }} Action
 * @typedef {{ agent: Agent, id: string, file: string, mtime: number }} SessionFile
 * @typedef {SessionFile & { cwd: string | null, start: number, actions: Action[], unread: number }} Session
 */

export const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", gemini: "Gemini CLI" };

/** @param {string} dir @param {number} depth @param {(f: string) => boolean} keep @returns {string[]} */
function walk(dir, depth, keep) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0) out.push(...walk(p, depth - 1, keep)); }
    else if (keep(p)) out.push(p);
  }
  return out;
}

/** @param {{ home?: string, since?: number, agents?: Agent[] }} [opts] @returns {SessionFile[]} newest first */
export function findSessions({ home = homedir(), since = 0, agents } = {}) {
  /** @type {[Agent, string[]][]} */
  const found = [
    ["claude", walk(join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"), 4, (f) => f.endsWith(".jsonl"))],
    ["codex", walk(join(process.env.CODEX_HOME || join(home, ".codex"), "sessions"), 4, (f) => f.endsWith(".jsonl"))],
    ["cursor", walk(join(home, ".cursor", "projects"), 5, (f) => f.endsWith(".jsonl") && f.includes("agent-transcripts"))],
    ["gemini", walk(join(home, ".gemini", "tmp"), 3, (f) => /[\\/]chats[\\/][^\\/]+\.json$/.test(f))],
  ];
  /** @type {SessionFile[]} */
  const out = [];
  for (const [agent, files] of found) {
    if (agents?.length && !agents.includes(agent)) continue;
    for (const file of files) {
      const mtime = statSync(file).mtimeMs;
      if (mtime >= since) out.push({ agent, id: basename(file).replace(/\.jsonl?$/, ""), file, mtime });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Guess the agent of a log given by path. @param {string} file @returns {Agent} */
export function guessAgent(file) {
  if (file.endsWith(".json")) return "gemini";
  const head = readFileSync(file, "utf8").slice(0, 4000);
  if (/"type":\s*"(session_meta|response_item|event_msg)"/.test(head)) return "codex";
  return /"sessionId"|"parentUuid"/.test(head) ? "claude" : "cursor";
}

/** Plain text of a content field in any of the shapes agents use. @param {any} c @returns {string} */
function textOf(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(textOf).filter(Boolean).join("\n");
  if (c && typeof c === "object") return textOf(c.text ?? c.output ?? c.content ?? "");
  return "";
}

/** What the person typed, without the context blocks agents wrap around it. @param {string} raw */
export function cleanPrompt(raw) {
  const query = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw);
  let s = query ? query[1] : raw.replace(/^## My request for Codex:\s*/m, "");
  s = s.replace(/<([a-zA-Z][\w-]*)[^>]*>[\s\S]*?<\/\1>/g, " ").replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return /^(# AGENTS\.md|Caveat:|\[Request interrupted|This session is being continued)/.test(s) ? "" : s;
}

/** @param {string} s */
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** @param {SessionFile} f @returns {Promise<Session>} */
export async function readSession(f) {
  /** @type {Session} */
  const s = { ...f, cwd: null, start: 0, actions: [], unread: 0 };
  if (f.agent === "gemini") readGemini(s);
  else {
    const read = f.agent === "codex" ? codexReader(s) : claudeReader(s);
    for await (const line of createInterface({ input: createReadStream(f.file, "utf8"), crlfDelay: Infinity })) {
      if (!line) continue;
      const o = json(line);
      if (o && typeof o === "object") read(o); else s.unread++;
    }
  }
  s.start ||= s.actions[0]?.ts || f.mtime;
  return s;
}

/** Claude Code and Cursor share the same message shape. @param {Session} s */
function claudeReader(s) {
  let prompt = "";
  /** @type {Map<string, Action>} */
  const open = new Map();
  let n = 0;
  return (/** @type {any} */ o) => {
    const role = o.type === "user" || o.type === "assistant" ? o.type : o.type === undefined ? o.role : null;
    if (!role || !o.message) return;
    const ts = Date.parse(o.timestamp ?? "") || 0;
    if (o.cwd) s.cwd ??= o.cwd;
    if (ts) s.start ||= ts;
    const content = o.message.content;
    if (role === "user") {
      const blocks = Array.isArray(content) ? content : [{ type: "text", text: String(content ?? "") }];
      for (const b of blocks) {
        if (b?.type === "text" && !o.isMeta) prompt = cleanPrompt(b.text ?? "") || prompt;
        if (b?.type !== "tool_result") continue;
        const a = open.get(b.tool_use_id);
        if (!a) continue;
        a.output = textOf(b.content).slice(0, 4000);
        a.outcome = !b.is_error ? "ok" : a.type === "shell" && /^\s*(Error: )?(Exit code|Command (failed|timed out))/i.test(a.output) ? "error" : "blocked";
        if (o.toolUseResult?.type === "create") a.created = true;
      }
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type !== "tool_use") continue;
      const id = b.id ?? `${s.id}:${n++}`;
      const a = toolAction(b.name, b.input ?? {}, { id, ts: ts || s.mtime, cwd: o.cwd ?? s.cwd ?? cursorCwd(s), prompt });
      if (a) { s.actions.push(a); open.set(id, a); }
    }
  };
}

/** Cursor names its project folder after the path, with "/" as "-". @param {Session} s */
function cursorCwd(s) {
  if (s.agent !== "cursor") return null;
  const m = /projects[\\/]([^\\/]+)[\\/]agent-transcripts/.exec(s.file);
  if (!m) return null;
  /** @type {(dir: string, parts: string[]) => string | null} */
  const descend = (dir, parts) => {
    if (!parts.length) return dir;
    for (let k = parts.length; k > 0; k--) {
      const next = join(dir, parts.slice(0, k).join("-"));
      if (existsSync(next)) { const r = descend(next, parts.slice(k)); if (r) return r; }
    }
    return null;
  };
  s.cwd = descend("/", m[1].split("-"));
  return s.cwd;
}

/**
 * @param {string} name @param {any} input
 * @param {{ id: string, ts: number, cwd: string | null, prompt: string }} base
 * @returns {Action | null}
 */
function toolAction(name, input, base) {
  /** @type {Pick<Action, "outcome" | "output">} */
  const rest = { outcome: "unknown", output: "" };
  const path = input.file_path ?? input.path ?? input.notebook_path ?? input.target_file;
  if (/^(Bash|Shell|run_terminal_cmd|run_shell_command|exec_command|shell|shell_command|local_shell)$/.test(name)) {
    const raw = input.command ?? input.cmd;
    // ["bash", "-lc", "script"] or a plain argv
    const command = Array.isArray(raw) ? (/^-\w*c$/.test(raw[1] ?? "") ? raw[2] : raw.join(" ")) : raw;
    if (typeof command !== "string") return null;
    const cwd = input.workdir ?? input.working_directory ?? input.directory ?? base.cwd;
    return { ...base, ...rest, type: "shell", command, cwd, background: input.run_in_background === true || input.is_background === true };
  }
  if (typeof path === "string") {
    if (/^(Write|write_file|create_file)$/.test(name)) return { ...base, ...rest, type: "write", path };
    if (/^(Edit|MultiEdit|NotebookEdit|StrReplace|replace|edit_file|search_replace)$/.test(name)) return { ...base, ...rest, type: "edit", path };
    if (/^(Delete|delete_file)$/.test(name)) return { ...base, ...rest, type: "delete", path };
  }
  if (name.startsWith("mcp__")) return { ...base, ...rest, type: "tool", tool: name };
  return null;
}

/** @param {string} patch @param {Omit<Action, "type" | "id"> & { id: string }} base @returns {Action[]} */
function patchActions(patch, base) {
  /** @type {Action[]} */
  const out = [];
  let k = 0;
  for (const m of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) {
    const type = m[1] === "Add" ? "write" : m[1] === "Update" ? "edit" : "delete";
    out.push({ ...base, id: `${base.id}:${k++}`, type, path: m[2].trim(), created: m[1] === "Add" });
  }
  return out;
}

/**
 * Newer Codex versions run tools from JavaScript. This pulls the literal shell
 * commands and patches out of that source without running it.
 * @param {string} js @returns {{ commands: string[], patches: string[] }}
 */
export function literalsFromJs(js) {
  /** @type {string[]} */
  const commands = [];
  /** @type {string[]} */
  const patches = [];
  for (let i = 0; i < js.length; i++) {
    const q = js[i];
    if (q === "/" && js[i + 1] === "/") { const e = js.indexOf("\n", i); if (e < 0) break; i = e; continue; }
    if (q !== "`" && q !== '"' && q !== "'") continue;
    const before = js.slice(Math.max(0, i - 40), i);
    let v = "", j = i + 1;
    for (; j < js.length && js[j] !== q; j++) {
      if (js[j] !== "\\") { v += js[j]; continue; }
      const e = js[++j];
      v += e === "n" ? "\n" : e === "t" ? "\t" : e === "\n" ? "" : e ?? "";
    }
    i = j;
    if (v.includes("*** Begin Patch")) patches.push(v);
    else if (/\b(cmd|command)["']?\s*:\s*$/.test(before) || /\)\s*\(\s*$/.test(before)) commands.push(v);
  }
  return { commands, patches };
}

/** @param {Session} s */
function codexReader(s) {
  let prompt = "";
  /** @type {Map<string, Action[]>} */
  const open = new Map();
  return (/** @type {any} */ o) => {
    const p = o.payload;
    if (!p) return;
    const ts = Date.parse(o.timestamp ?? "") || s.mtime;
    if (o.type === "session_meta" || o.type === "turn_context") { if (p.cwd) s.cwd = p.cwd; s.start ||= ts; return; }
    if (p.type === "user_message") { prompt = cleanPrompt(p.message ?? "") || prompt; return; }
    if (p.type === "message" && p.role === "user") { prompt = cleanPrompt(textOf(p.content)) || prompt; return; }
    const base = { id: `${s.id}:${p.call_id ?? ts}`, ts, cwd: s.cwd, prompt, outcome: /** @type {Outcome} */ ("unknown"), output: "" };
    /** @type {Action[]} */
    let acts = [];
    if (p.type === "function_call") {
      const args = json(p.arguments ?? "") ?? {};
      if (p.name === "apply_patch") acts = patchActions(args.input ?? args.patch ?? "", base);
      else {
        const a = toolAction(p.namespace && String(p.namespace).startsWith("mcp__") ? `${String(p.namespace).replace(/_+$/, "")}__${p.name}` : p.name ?? "", args, base);
        if (a) acts = [a];
      }
    } else if (p.type === "local_shell_call") {
      const a = toolAction("local_shell", { command: p.action?.command, workdir: p.action?.working_directory }, base);
      if (a) acts = [a];
    } else if (p.type === "custom_tool_call") {
      const src = String(p.input ?? "");
      if (p.name === "apply_patch") acts = patchActions(src, base);
      else if (p.name === "exec") {
        const { commands, patches } = literalsFromJs(src);
        acts = commands.map((command, k) => /** @type {Action} */ ({ ...base, id: `${base.id}:c${k}`, type: "shell", command }));
        patches.forEach((x, k) => acts.push(...patchActions(x, { ...base, id: `${base.id}:p${k}` })));
      }
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const out = textOf(p.output).slice(0, 4000);
      const code = /exit(?:ed with)?[ _]code"?:? ?(\d+)/i.exec(out)?.[1] ?? p.output?.metadata?.exit_code;
      for (const a of open.get(p.call_id) ?? []) {
        a.output = out;
        a.outcome = /rejected by user|denied by|not permitted by/i.test(out.slice(0, 300)) ? "blocked"
          : code !== undefined ? (Number(code) === 0 ? "ok" : "error") : /^Script (failed|error)/i.test(out) ? "error" : "ok";
      }
      return;
    }
    if (acts.length) { s.actions.push(...acts); if (p.call_id) open.set(p.call_id, acts); }
  };
}

/** @param {Session} s */
function readGemini(s) {
  const o = json(readFileSync(s.file, "utf8"));
  if (!o || !Array.isArray(o.messages)) { s.unread++; return; }
  s.start = Date.parse(o.startTime ?? "") || 0;
  const root = join(dirname(dirname(s.file)), ".project_root");
  if (existsSync(root)) s.cwd = readFileSync(root, "utf8").trim() || null;
  let prompt = "";
  for (const m of o.messages) {
    if (m.type === "user") prompt = cleanPrompt(textOf(m.content)) || prompt;
    for (const c of m.toolCalls ?? []) {
      const ts = Date.parse(c.timestamp ?? m.timestamp ?? "") || s.mtime;
      const a = toolAction(c.name ?? "", c.args ?? {}, { id: `${s.id}:${c.id}`, ts, cwd: s.cwd, prompt });
      if (!a) continue;
      const r = c.result?.[0]?.functionResponse?.response;
      a.output = textOf(r?.output).slice(0, 4000);
      a.outcome = c.status === "cancelled" ? "blocked" : c.status === "error" || r?.exitCode ? "error" : c.status === "success" ? "ok" : "unknown";
      s.actions.push(a);
    }
  }
}
