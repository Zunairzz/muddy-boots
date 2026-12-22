// @ts-check
/**
 * Read-only checks: is the thing an agent left still here today?
 * Every command below only lists state. Nothing is changed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * @typedef {(cmd: string, args: string[]) => string | null} Run null when the tool is missing or fails
 * @typedef {{ state: "here" | "gone" | "unknown", pid?: number, mtime?: number, birth?: number, dir?: boolean }} Probe
 *   birth is only set where the system records it reliably
 */

/** @type {Run} */
export function runTool(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, maxBuffer: 32e6, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ANALYTICS: "1", NO_COLOR: "1" } });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/** @param {{ run?: Run, home?: string }} [opts] */
export function makeProber({ run = runTool, home = homedir() } = {}) {
  /** @type {Map<string, any>} */
  const cache = new Map();
  /** @template T @param {string} k @param {() => T} f @returns {T} */
  const once = (k, f) => { if (!cache.has(k)) cache.set(k, f()); return cache.get(k); };
  /** First word of every line, as a set. @param {string} cmd @param {string[]} args @returns {Set<string> | null} */
  const listed = (cmd, args) => once([cmd, ...args].join(" "), () => {
    const o = run(cmd, args);
    return o === null ? null : new Set(o.split("\n").map((l) => l.trim().split(/\s+/)[0].toLowerCase()).filter(Boolean));
  });
  /** @param {(Set<string> | null)[]} sets @param {string} name @returns {Probe} */
  const among = (sets, name) => ({ state: sets.some((s) => s?.has(name.toLowerCase())) ? "here" : sets.some((s) => s === null) ? "unknown" : "gone" });

  const npmGlobals = () => once("npm-g", () => {
    // npm ls exits non-zero on peer warnings, so ask for the folder and look inside.
    const root = run("npm", ["root", "-g"])?.trim();
    return root || null;
  });
  const processes = () => once("ps", () => {
    const o = run("ps", ["-axo", "pid=,lstart=,command="]);
    if (o === null) return null;
    return o.split("\n").map((l) => /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(l)).filter((m) => m !== null)
      .map((m) => ({ pid: Number(m[1]), start: Date.parse(m[2]), command: m[3] }));
  });
  const cwdOf = (/** @type {number} */ pid) => once(`cwd${pid}`, () => run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])?.split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? null);

  /** @param {[string, string] | undefined} probe @param {number} ts @returns {Probe} */
  return (probe, ts) => {
    if (!probe) return { state: "unknown" };
    const [type, name] = probe;
    switch (type) {
      case "file": {
        try { const st = lstatSync(name); return { state: "here", mtime: st.mtimeMs, dir: st.isDirectory(), birth: process.platform === "darwin" ? st.birthtimeMs : undefined }; } catch { return { state: "gone" }; }
      }
      case "npm": { const root = npmGlobals(); return { state: root === null ? "unknown" : existsSync(join(root, name)) ? "here" : "gone" }; }
      case "pnpm": { const root = once("pnpm-g", () => run("pnpm", ["root", "-g"])?.trim() || null); return { state: root === null ? "unknown" : existsSync(join(root, name)) ? "here" : "gone" }; }
      case "bun": return { state: existsSync(join(home, ".bun/install/global/node_modules", name)) ? "here" : "gone" };
      case "brew": return among([listed("brew", ["list", "--formula", "-1"]), listed("brew", ["list", "--cask", "-1"])], basename(name));
      case "brew-tap": return among([listed("brew", ["tap"])], name);
      case "brew-service": {
        const o = once("brew-services", () => run("brew", ["services", "list"]));
        return { state: o === null ? "unknown" : new RegExp(`^${name.replace(/[^\w@-]/g, ".")}\\s+(started|scheduled)`, "m").test(o) ? "here" : "gone" };
      }
      case "pip": return among([once("pip", () => { const o = run("python3", ["-m", "pip", "list", "--format=freeze"]); return o === null ? null : new Set(o.split("\n").map((l) => l.split("==")[0].toLowerCase().replace(/_/g, "-"))); })], name.replace(/_/g, "-"));
      case "pipx": return among([listed("pipx", ["list", "--short"])], name);
      case "uv": return among([listed("uv", ["tool", "list"])], name);
      case "cargo": return among([listed("cargo", ["install", "--list"])], name);
      case "gem": return among([listed("gem", ["list", "--local"])], name);
      case "ollama": { const s = listed("ollama", ["list"]); return among([s], name.includes(":") ? name : `${name}:latest`); }
      case "go": return { state: existsSync(join(home, "go/bin", basename(name.replace(/@.*$/, "").replace(/\/v\d+$/, "")))) ? "here" : "gone" };
      case "code-ext": return among([listed("code", ["--list-extensions"])], name);
      case "cursor-ext": return among([listed("cursor", ["--list-extensions"])], name);
      case "gitconfig": {
        if (run("git", ["--version"]) === null) return { state: "unknown" };
        return { state: run("git", ["config", "--global", "--get", name]) === null ? "gone" : "here" };
      }
      case "launchd": {
        const o = once("launchctl", () => run("launchctl", ["list"]));
        return { state: o === null ? "unknown" : o.split("\n").some((l) => l.split("\t")[2] === name) ? "here" : "gone" };
      }
      case "crontab": return { state: run("crontab", ["-l"])?.trim() ? "here" : "gone" };
      case "docker-name": return among([listed("docker", ["ps", "-a", "--format", "{{.Names}}"])], name);
      case "docker-image": return among([listed("docker", ["ps", "-a", "--format", "{{.Image}}"])], name);
      case "docker-volume": return among([listed("docker", ["volume", "ls", "-q"])], name);
      case "compose": return among([listed("docker", ["ps", "-a", "--format", "{{.Label \"com.docker.compose.project.working_dir\"}}"])], name);
      case "process": {
        // Same folder, and started within seconds of the agent's command.
        const all = processes();
        if (!all || !name) return { state: "unknown" };
        const near = all.filter((p) => p.pid !== process.pid && p.start >= ts - 3000 && p.start <= ts + 20000);
        const hit = near.find((p) => { const d = cwdOf(p.pid); return d !== null && (d === name || d.startsWith(`${name}/`)); });
        return hit ? { state: "here", pid: hit.pid } : { state: "gone" };
      }
      default: return { state: "unknown" };
    }
  };
}
