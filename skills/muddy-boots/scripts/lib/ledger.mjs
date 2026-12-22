// @ts-check
/** Replays every action in time order and keeps what is left at the end. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { actionEffects, projectRoot, removeFile } from "./effects.mjs";

/**
 * @typedef {import("./effects.mjs").Effect} Effect
 * @typedef {import("./logs.mjs").Session} Session
 * @typedef {Effect & { ts: number, lastTs: number, times: number, agent: import("./logs.mjs").Agent, session: string,
 *   project: string | null, prompt: string, command: string, sure: boolean,
 *   state: "here" | "gone" | "unknown" | "remote", pid?: number }} Footprint
 */

/**
 * @param {Session[]} sessions
 * @param {{ home?: string, exists?: (p: string) => boolean, probe?: ((p: [string, string] | undefined, ts: number) => import("./probe.mjs").Probe) | null }} [opts]
 * @returns {{ footprints: Footprint[], actions: number, cleaned: number }}
 */
export function buildLedger(sessions, { home = homedir(), exists = existsSync, probe = null } = {}) {
  /** @type {Map<string, string | null>} */
  const roots = new Map();
  const rootOf = (/** @type {string | null} */ d) => {
    const k = d ?? "";
    if (!roots.has(k)) roots.set(k, projectRoot(d, exists, home));
    return roots.get(k) ?? null;
  };
  const seen = new Set();
  const all = sessions.flatMap((s) => s.actions.map((a) => ({ a, s }))).sort((x, y) => x.a.ts - y.a.ts);
  /** @type {Map<string, Footprint>} */
  const open = new Map();
  let actions = 0, cleaned = 0;

  for (const { a, s } of all) {
    if (seen.has(a.id)) continue; // resumed sessions copy their history
    seen.add(a.id);
    actions++;
    const root = rootOf(s.cwd ?? a.cwd);
    for (const e of actionEffects(a, { home, root, exists })) {
      const sure = a.outcome !== "error";
      const old = open.get(e.key);
      if (e.op === "remove") {
        if (!sure) continue;
        if (e.cat === "deleted") {
          for (const [k, f] of open) if (f.cat !== "deleted" && (k === e.key || k.startsWith(`${e.key}/`))) { open.delete(k); cleaned++; }
          if (old && old.cat !== "deleted") continue; // the agent removed its own file
        } else { if (old) { open.delete(e.key); cleaned++; } continue; }
      } else if (old && old.cat !== "deleted") {
        old.times++; old.lastTs = a.ts; old.sure ||= sure;
        continue;
      }
      if (old && e.probe?.[0] === "file") Object.assign(e, { created: false, fresh: false, undo: null, note: "written again after the agent deleted it" });
      open.set(e.key, {
        ...e, ts: a.ts, lastTs: a.ts, times: 1, agent: s.agent, session: s.id, project: root, prompt: a.prompt,
        command: a.command ?? a.tool ?? `${a.type} ${a.path}`, sure, state: e.cat === "remote" ? "remote" : "unknown",
      });
    }
  }

  /** @type {Footprint[]} */
  const footprints = [];
  for (const f of open.values()) {
    if (f.cat === "remote") { footprints.push(f); continue; }
    if (!probe) { if (f.probe?.[0] !== "process") footprints.push(f); continue; }
    const r = probe(f.probe, f.lastTs);
    f.state = r.state;
    if (f.cat === "deleted") {
      if (r.state !== "gone") continue; // it came back
      f.state = "here";
    }
    if (f.probe?.[0] === "process") {
      if (r.state !== "here") continue; // finished background jobs are not leftovers
      f.pid = r.pid;
      f.undo = ["kill", String(r.pid)];
    }
    if (!f.created && f.fresh && f.probe?.[0] === "file" && r.birth && r.birth >= f.ts - 5000 && r.birth <= f.ts + 60000 && !r.dir) {
      f.created = true;
      f.undo = removeFile(f.probe[1]);
      f.note = undefined;
    }
    if (f.undo && f.probe?.[0] === "file" && f.created && r.mtime && r.mtime > f.lastTs + 120000) {
      f.undo = null;
      f.note = "changed again after the agent wrote it: check before deleting";
    }
    // A failed command with nothing to show for it left nothing.
    if (!f.sure && f.state !== "here") continue;
    footprints.push(f);
  }
  // Files in another git project are already tracked there: one line per project.
  /** @type {Map<string, Footprint & { files: string[] }>} */
  const repos = new Map();
  const kept = footprints.filter((f) => {
    if (f.cat !== "files" || f.probe?.[0] !== "file") return true;
    const repo = rootOf(posix.dirname(f.probe[1]));
    if (!repo || !exists(posix.join(repo, ".git"))) return true;
    const r = repos.get(repo);
    if (r) { r.files.push(f.probe[1]); r.lastTs = Math.max(r.lastTs, f.lastTs); return false; }
    repos.set(repo, Object.assign(f, { files: [f.probe[1]] }));
    return true;
  });
  for (const [repo, f] of repos) Object.assign(f, { key: `repo:${repo}`, title: `${repo}/  (another git project, ${f.files.length} file${f.files.length === 1 ? "" : "s"})`, undo: null, times: 1, note: "tracked by git: check `git status` there" });
  return { footprints: kept.sort((x, y) => y.lastTs - x.lastTs), actions, cleaned };
}
