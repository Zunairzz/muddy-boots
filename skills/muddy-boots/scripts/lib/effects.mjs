// @ts-check
/**
 * Decides what a shell command, file write or connector call left behind
 * outside the project. Rules only fire on commands they fully understand;
 * a missed footprint is better than an invented one.
 */
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { posix } from "node:path";
import { parseShell, resolvePath } from "./shell.mjs";

/**
 * @typedef {import("./logs.mjs").Action} Action
 * @typedef {import("./shell.mjs").Command} Command
 * @typedef {"packages" | "config" | "files" | "deleted" | "running" | "remote"} Category
 * @typedef {{ op: "add" | "remove", cat: Category, key: string, title: string, undo?: string[] | null,
 *   note?: string, probe?: [string, string], created?: boolean, fresh?: boolean }} Effect
 *   created: the log says the file is new. fresh: a plain write, so its birth time can tell.
 * @typedef {{ home: string, root: string | null, exists: (p: string) => boolean }} Ctx
 */

export const CATEGORIES = /** @type {Record<Category, string>} */ ({
  packages: "Installed on your machine",
  running: "Still running",
  config: "Settings and services",
  files: "Files outside the project",
  deleted: "Deleted outside the project",
  remote: "Left your machine",
});

const NAME = /^@?[A-Za-z0-9][\w./+@:=~^<>[\],-]*$/;
const LOCAL = /^(localhost|127\.|0\.0\.0\.0|\[?::1|host\.docker\.internal|[^/:]*\.(local|localhost|test)([:/]|$))/;

/** Nearest folder with a .git, else the folder itself. @param {string | null} cwd @param {Ctx["exists"]} [exists] */
export function projectRoot(cwd, exists = existsSync, home = homedir()) {
  if (!cwd) return null;
  for (let d = cwd; d !== "/" && d !== "." && d !== home; d = posix.dirname(d)) if (exists(posix.join(d, ".git"))) return d;
  return cwd;
}

/** @param {string} p @param {string} dir */
const inside = (p, dir) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);

/** Scratch space, caches and the agents' own bookkeeping. @param {string} p @param {string} home */
function isNoise(p, home) {
  return ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/dev", "/proc", tmpdir()].some((d) => inside(p, d) && !inside(home, d))
    || /\/(node_modules|__pycache__|\.git)\//.test(p)
    || ["Library/Caches", ".cache", ".npm", ".claude/projects", ".claude/plans", ".claude/todos", ".codex/sessions", ".cursor/projects", ".gemini/tmp"].some((d) => inside(p, posix.join(home, d)));
}

/** Files that change how the shell, an agent or a tool behaves. @param {string} p @param {string} home */
function isConfig(p, home) {
  if (!inside(p, home)) return inside(p, "/etc") || inside(p, "/Library");
  const r = p.slice(home.length + 1);
  return /^\.(z|ba|pro)[\w]*(rc|env|file|login|profile)$/.test(r) || /^\.(profile|npmrc|netrc|gitconfig|gitignore_global|vimrc|tmux\.conf|yarnrc)/.test(r)
    || /^\.(ssh|aws|config|claude|codex|cursor|gemini|copilot|agents|docker|kube)\//.test(r) || /^\.claude\.json$/.test(r) || /^Library\/(LaunchAgents|Application Support)\//.test(r);
}

/** @param {string} path */
export const removeFile = (path) => ["rm", "-i", path];

/** @param {"write" | "edit" | "append" | "delete"} how @param {string | null} path @param {Ctx} ctx @param {boolean} [created] @returns {Effect[]} */
export function fileEffect(how, path, ctx, created) {
  if (!path || path === "/" || path === ctx.home || isNoise(path, ctx.home)) return [];
  // A session opened in the home folder has no project, so everything there counts.
  if (ctx.root && ctx.root !== ctx.home && ctx.root !== "/" && inside(path, ctx.root)) return [];
  if (how === "delete") return [{ op: "remove", cat: "deleted", key: `file:${path}`, title: path, probe: ["file", path] }];
  const cat = isConfig(path, ctx.home) ? "config" : "files";
  return [{
    op: "add", cat, key: `file:${path}`, title: path, probe: ["file", path], created: created === true, fresh: how === "write",
    undo: created ? removeFile(path) : null,
    note: created ? undefined : how === "append" ? "lines were added at the end; remove them by hand" : how === "edit" ? "edited, not created: review it by hand" : "may have existed before: review it by hand",
  }];
}

/** Split words into flags and positionals. @param {string[]} args @param {string[]} [valued] flags that take a value */
function split(args, valued = []) {
  /** @type {string[]} */
  const pos = [];
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { pos.push(...args.slice(i + 1)); break; }
    if (a.length < 2 || !a.startsWith("-")) { pos.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) flags[a.slice(0, eq)] = a.slice(eq + 1);
    else if (valued.includes(a)) flags[a] = args[++i] ?? "";
    else flags[a] = "";
  }
  return { pos, flags, has: (/** @type {string[]} */ ...f) => f.some((x) => x in flags) };
}

/**
 * @param {string} tool label @param {string} probe @param {string[]} names @param {(n: string) => string[]} undo
 * @param {boolean} [removing] @returns {Effect[]}
 */
function packages(tool, probe, names, undo, removing = false) {
  return names.filter((n) => NAME.test(n) && !/^\.{0,2}\//.test(n) && n !== ".").map((raw) => {
    const name = tool === "go" ? raw : raw.replace(/(.)(@|[=<>~^[]).*$/, "$1");
    return { op: removing ? "remove" : "add", cat: "packages", key: `${probe}:${name}`, title: `${tool}  ${name}`, probe: [probe, name], undo: undo(name) };
  });
}

/** @param {string} what @param {string} key @param {string} [note] @returns {Effect[]} */
const remote = (what, key, note) => [{ op: "add", cat: "remote", key: `remote:${key}`, title: what, note }];

/** Text of "a b c" cut to a readable length. @param {string[]} w @param {number} [n] */
const brief = (w, n = 90) => { const s = w.join(" ").replace(/\s+/g, " "); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

const DEPLOY = /** @type {Record<string, RegExp>} */ ({
  terraform: /^(apply|destroy|import)$/, tofu: /^(apply|destroy|import)$/, pulumi: /^(up|destroy)$/,
  kubectl: /^(apply|delete|create|patch|scale|replace|edit|rollout|annotate|label|drain)$/, helm: /^(install|upgrade|uninstall|rollback)$/,
  netlify: /^deploy$/, wrangler: /^(deploy|publish)$/, fly: /^(deploy|launch|scale)$/, flyctl: /^(deploy|launch|scale)$/,
  firebase: /^deploy$/, railway: /^(up|deploy)$/, serverless: /^(deploy|remove)$/, eas: /^(submit|update)$/, cargo: /^publish$/, twine: /^upload$/, gem: /^push$/,
});

/**
 * @param {Command} c @param {Ctx} ctx @param {{ background: boolean, venv: boolean }} st @returns {Effect[]}
 */
function commandEffects(c, ctx, st) {
  /** @type {Effect[]} */
  const out = [];
  const path = (/** @type {{ text: string, dynamic: boolean, glob: boolean } | undefined} */ w) => (!w || w.dynamic || w.glob ? null : resolvePath(w.text, c.cwd, ctx.home));
  for (const r of c.redirects) if (r.op.startsWith(">")) out.push(...fileEffect(r.op === ">>" ? "append" : "write", path(r.target), ctx));

  let words = c.words;
  let background = c.background || st.background;
  for (;;) {
    const w = words[0]?.text;
    if (w === "sudo" || w === "command" || w === "exec" || w === "nohup" || w === "env" || w === "caffeinate") {
      if (w === "nohup") background = true;
      words = words.slice(1);
      while (words[0] && (/^-/.test(words[0].text) || /^[A-Za-z_]\w*=/.test(words[0].text))) words = words.slice(1);
    } else if (w === "timeout" || w === "gtimeout") words = words.slice(words[1]?.text.startsWith("-") ? 3 : 2);
    else break;
  }
  if (!words.length || words[0].dynamic) return out;
  let prog = posix.basename(words[0].text);
  const venvBin = /(^|\/)\.?venv[^/]*\/bin\//.test(words[0].text);
  let argWords = words.slice(1);
  if (/^python[\d.]*$/.test(prog) && argWords[0]?.text === "-m") { prog = argWords[1]?.text ?? prog; argWords = argWords.slice(2); }
  if (prog === "npx" || prog === "bunx" || (prog === "pnpm" && argWords[0]?.text === "dlx")) {
    if (prog === "pnpm") argWords = argWords.slice(1);
    while (argWords[0]?.text.startsWith("-")) argWords = argWords.slice(1);
    prog = argWords[0]?.text.replace(/(.)@.*$/, "$1") ?? "";
    argWords = argWords.slice(1);
  }
  const args = argWords.map((w) => w.text);
  const solid = argWords.filter((w) => !w.dynamic).map((w) => w.text); // names we are sure of
  if (args.includes("--dry-run") || args.includes("--help")) return out;
  const sub = args[0];

  if (/^(bash|sh|zsh)$/.test(prog)) {
    const k = args.findIndex((a) => /^-\w*c$/.test(a));
    if (k >= 0 && argWords[k + 1]) return [...out, ...shellEffects(argWords[k + 1].text, c.cwd, ctx, { ...st, background })];
  }

  switch (prog) {
    // --- packages ---
    case "npm": case "pnpm": case "yarn": case "bun": {
      const a = split(prog === "yarn" && sub === "global" ? solid.slice(1) : solid, ["--prefix", "--registry", "-C", "--filter"]);
      const global = a.has("-g", "--global") || a.flags["--location"] === "global" || (prog === "yarn" && sub === "global");
      const verb = a.pos[0];
      const names = a.pos.slice(1);
      const un = prog === "npm" ? ["npm", "uninstall", "-g"] : prog === "yarn" ? ["yarn", "global", "remove"] : [prog, "remove", "-g"];
      if (global && /^(i|install|add)$/.test(verb ?? "")) out.push(...packages(`${prog} -g`, prog, names, (n) => [...un, n]));
      if (global && /^(un|uninstall|rm|remove)$/.test(verb ?? "")) out.push(...packages(`${prog} -g`, prog, names, (n) => [...un, n], true));
      if (verb === "publish") out.push(...remote(`${prog} publish${c.cwd ? ` from ${c.cwd}` : ""}`, `${prog}-publish:${c.cwd}`, "a published version stays public; see `npm deprecate`"));
      if (prog === "npm" && verb === "config" && names[0] === "set" && names[1]) out.push({ op: "add", cat: "config", key: `npmrc:${names[1]}`, title: `npm config ${names[1].split("=")[0]}`, undo: ["npm", "config", "delete", names[1].split("=")[0]] });
      break;
    }
    case "brew": {
      const a = split(solid);
      const names = a.pos.slice(1);
      const cask = a.has("--cask");
      const un = (/** @type {string} */ n) => ["brew", "uninstall", ...(cask ? ["--cask"] : []), n];
      if (sub === "install") out.push(...packages(cask ? "brew --cask" : "brew", "brew", names, un));
      if (/^(uninstall|remove|rm)$/.test(sub ?? "")) out.push(...packages("brew", "brew", names, un, true));
      if (sub === "tap" && names[0]) out.push({ op: "add", cat: "packages", key: `brew-tap:${names[0]}`, title: `brew tap  ${names[0]}`, probe: ["brew-tap", names[0]], undo: ["brew", "untap", names[0]] });
      if (sub === "services" && /^(start|restart|stop)$/.test(names[0] ?? "") && names[1]) out.push({ op: names[0] === "stop" ? "remove" : "add", cat: "config", key: `brew-service:${names[1]}`, title: `brew service ${names[1]} (starts at login)`, probe: ["brew-service", names[1]], undo: ["brew", "services", "stop", names[1]] });
      break;
    }
    case "pip": case "pip3": {
      if (st.venv || venvBin || (c.cwd && ctx.exists(posix.join(c.cwd, ".venv")) && !args.includes("--user"))) break;
      const a = split(solid, ["-r", "--requirement", "-t", "--target", "-i", "--index-url", "-c", "--constraint", "-e", "--editable", "--prefix"]);
      if (a.has("-t", "--target", "--prefix")) break;
      const un = (/** @type {string} */ n) => ["python3", "-m", "pip", "uninstall", n];
      if (sub === "install") out.push(...packages("pip", "pip", a.pos.slice(1), un));
      if (sub === "uninstall") out.push(...packages("pip", "pip", a.pos.slice(1), un, true));
      break;
    }
    case "pipx": if (/^(install|uninstall)$/.test(sub ?? "")) out.push(...packages("pipx", "pipx", split(solid, ["--python"]).pos.slice(1, 2), (n) => ["pipx", "uninstall", n], sub === "uninstall")); break;
    case "uv": if (sub === "tool" && /^(install|uninstall)$/.test(args[1] ?? "")) out.push(...packages("uv tool", "uv", split(solid, ["--python", "--with", "--from"]).pos.slice(2, 3), (n) => ["uv", "tool", "uninstall", n], args[1] === "uninstall")); break;
    case "gem": if (/^(install|uninstall)$/.test(sub ?? "")) out.push(...packages("gem", "gem", split(solid, ["-v", "--version"]).pos.slice(1), (n) => ["gem", "uninstall", n], sub === "uninstall")); break;
    case "go": if (sub === "install" && args.some((x) => x.includes("@"))) out.push(...packages("go", "go", split(solid).pos.slice(1).filter((x) => x.includes("@")), (n) => ["rm", "-i", posix.join(ctx.home, "go/bin", posix.basename(n.replace(/@.*$/, "").replace(/\/v\d+$/, "")))])); break;
    case "ollama": if (sub === "pull" || sub === "rm") out.push(...packages("ollama", "ollama", solid.slice(1), (n) => ["ollama", "rm", n], sub === "rm")); break;
    case "apt": case "apt-get": case "dnf": case "pacman": {
      const a = split(solid);
      if (sub === "install" || sub === "-S") out.push(...packages(prog, "system", a.pos.filter((x) => x !== "install"), (n) => ["sudo", prog, ...(prog === "pacman" ? ["-R"] : ["remove"]), n]));
      break;
    }
    case "code": case "cursor": case "codium": {
      const k = args.indexOf("--install-extension");
      if (k >= 0 && args[k + 1]) out.push({ op: "add", cat: "packages", key: `${prog}-ext:${args[k + 1]}`, title: `${prog} extension  ${args[k + 1]}`, probe: [`${prog}-ext`, args[k + 1]], undo: [prog, "--uninstall-extension", args[k + 1]] });
      break;
    }
    case "skills": {
      const a = split(solid, ["-a", "--agent", "-s", "--skill"]);
      if (/^(add|a|install)$/.test(sub ?? "") && a.has("-g", "--global") && a.pos[1]) out.push({ op: "add", cat: "config", key: `skills:${a.pos[1]}`, title: `agent skill  ${a.pos[1]} (all projects)`, note: "remove it with `npx skills remove -g`" });
      break;
    }

    // --- settings and services ---
    case "git": {
      let rest = solid, dir = c.cwd;
      while (rest[0]?.startsWith("-")) { if (rest[0] === "-C") dir = resolvePath(rest[1] ?? "", c.cwd, ctx.home); rest = rest.slice(rest[0] === "-C" || rest[0] === "-c" ? 2 : 1); }
      const a = split(rest.slice(1), ["-b", "--branch", "--depth", "-o"]);
      if (rest[0] === "config" && a.has("--global", "--system")) {
        const [key, value] = a.pos[0] === "set" || a.pos[0] === "unset" ? a.pos.slice(1) : a.pos;
        const unset = a.has("--unset", "--unset-all") || a.pos[0] === "unset";
        if (key && (value !== undefined || unset) && !a.has("--get", "--get-all", "--list", "-l")) out.push({ op: unset ? "remove" : "add", cat: "config", key: `gitconfig:${key}`, title: `git config --global ${key}`, probe: ["gitconfig", key], undo: ["git", "config", "--global", "--unset", key], note: "if it had a value before, set that back instead" });
      }
      if (rest[0] === "push") {
        const force = a.has("-f", "--force", "--force-with-lease") || a.pos.slice(1).some((x) => x.startsWith("+"));
        const where = dir ? posix.basename(projectRoot(dir, ctx.exists, ctx.home) ?? dir) : "a repo";
        const what = a.has("--delete", "-d") ? `git push --delete ${brief(a.pos.slice(1))}` : `git push${force ? " --force" : ""}${a.has("--tags") ? " --tags" : ""}${a.pos.length ? ` ${brief(a.pos)}` : ""}`;
        out.push(...remote(`${what}  (${where})`, `push:${dir}:${what}`, force ? "force push: it rewrote history on the remote" : undefined));
      }
      if (rest[0] === "clone" && a.pos[0]) out.push(...fileEffect("write", resolvePath(a.pos[1] ?? posix.basename(a.pos[0]).replace(/\.git$/, ""), dir, ctx.home), ctx).map((e) => ({ ...e, title: `${e.title}  (git clone)`, note: "a cloned repo: delete the folder if you do not need it" })));
      if (rest[0] === "worktree" && a.pos[0] === "add" && a.pos[1]) out.push(...fileEffect("write", resolvePath(a.pos[1], dir, ctx.home), ctx).map((e) => ({ ...e, title: `${e.title}  (git worktree)`, undo: dir ? ["git", "-C", dir, "worktree", "remove", /** @type {[string, string]} */ (e.probe)[1]] : null, note: undefined })));
      if (rest[0] === "worktree" && a.pos[0] === "remove" && a.pos[1]) out.push(...fileEffect("delete", resolvePath(a.pos[1], dir, ctx.home), ctx));
      break;
    }
    case "launchctl": if (/^(load|bootstrap|enable)$/.test(sub ?? "")) { const t = solid[solid.length - 1]; out.push({ op: "add", cat: "config", key: `launchd:${t}`, title: `launchd ${sub} ${t}`, probe: ["launchd", posix.basename(t).replace(/\.plist$/, "")], note: "a background service; unload it with `launchctl bootout`" }); } break;
    case "systemctl": if (/^(enable|start)$/.test(split(solid).pos[0] ?? "")) { const a = split(solid); const u = a.has("--user") ? ["--user"] : []; for (const n of a.pos.slice(1)) out.push({ op: "add", cat: "config", key: `systemd:${n}`, title: `systemd ${a.pos[0]} ${n}`, undo: ["systemctl", ...u, "disable", "--now", n] }); } break;
    case "crontab": if (args.length && !args.includes("-l")) out.push({ op: args.includes("-r") ? "remove" : "add", cat: "config", key: "crontab", title: args.includes("-r") ? "crontab removed" : "crontab replaced", probe: ["crontab", ""], note: "check it with `crontab -l`" }); break;
    case "defaults": if (sub === "write" && args[1]) out.push({ op: "add", cat: "config", key: `defaults:${args[1]}:${args[2]}`, title: `macOS setting ${args[1]} ${args[2] ?? ""}`, undo: ["defaults", "delete", args[1], ...(args[2] ? [args[2]] : [])], note: "deleting it returns to the system default" }); break;
    case "claude": case "codex": case "gemini":
      if (sub === "mcp" && args[1] === "add") {
        const a = split(solid.slice(2), ["-s", "--scope", "-t", "--transport", "-e", "--env", "-H", "--header"]);
        if (a.pos[0]) out.push({ op: "add", cat: "config", key: `mcp:${prog}:${a.pos[0]}`, title: `${prog} MCP server ${a.pos[0]}`, undo: [prog, "mcp", "remove", a.pos[0]] });
      }
      if (sub === "mcp" && args[1] === "remove" && args[2]) out.push({ op: "remove", cat: "config", key: `mcp:${prog}:${args[2]}`, title: "" });
      if (sub === "plugin" && /^(install|i)$/.test(args[1] ?? "") && args[2]) out.push({ op: "add", cat: "config", key: `plugin:${prog}:${args[2]}`, title: `${prog} plugin ${args[2]}`, undo: [prog, "plugin", "uninstall", args[2]] });
      break;

    // --- containers ---
    case "docker": case "podman": {
      const a = split(solid.slice(1), ["--name", "-p", "--publish", "-v", "--volume", "-e", "--env", "--network", "--restart", "-w", "--mount", "--platform", "--env-file", "-f", "--file"]);
      const name = a.flags["--name"];
      if (sub === "run" && a.has("-d", "--detach", "-dit", "-itd") && (name || a.pos[0])) out.push({ op: "add", cat: "running", key: `docker:${name ?? a.pos[0]}`, title: `${prog} container ${name ?? a.pos[0]}`, probe: [name ? "docker-name" : "docker-image", name ?? a.pos[0]], undo: name ? [prog, "rm", "-f", name] : null, note: name ? undefined : "it has no fixed name: find it with `docker ps`" });
      if (sub === "rm" || sub === "stop") for (const n of a.pos) out.push({ op: "remove", cat: "running", key: `docker:${n}`, title: "" });
      if (sub === "compose") {
        const up = a.pos.includes("up"), down = a.pos.includes("down");
        if ((up && a.has("-d", "--detach")) || down) out.push({ op: down ? "remove" : "add", cat: "running", key: `compose:${c.cwd}`, title: `docker compose stack in ${c.cwd ?? "?"}`, probe: ["compose", c.cwd ?? ""], undo: c.cwd ? [prog, "compose", "--project-directory", c.cwd, "down"] : null });
      }
      if (sub === "volume" && a.pos[0] === "create" && a.pos[1]) out.push({ op: "add", cat: "running", key: `docker-volume:${a.pos[1]}`, title: `docker volume ${a.pos[1]}`, probe: ["docker-volume", a.pos[1]], undo: [prog, "volume", "rm", a.pos[1]] });
      if (sub === "push" && a.pos[0]) out.push(...remote(`${prog} push ${a.pos[0]}`, `docker-push:${a.pos[0]}`));
      break;
    }

    // --- files ---
    case "tee": for (const w of argWords) if (!w.text.startsWith("-")) out.push(...fileEffect(args.includes("-a") ? "append" : "write", path(w), ctx)); break;
    case "touch": for (const w of argWords) if (!w.text.startsWith("-")) out.push(...fileEffect("write", path(w), ctx)); break;
    case "sed": case "gsed": if (args.some((x) => /^-\w*i/.test(x))) { const last = argWords[argWords.length - 1]; out.push(...fileEffect("edit", path(last), ctx)); } break;
    case "cp": case "mv": case "ln": case "install": case "rsync": {
      const files = argWords.filter((w) => !w.text.startsWith("-"));
      const dest = files[files.length - 1];
      if (prog === "rsync" && files.some((w) => /^[^/]+:/.test(w.text))) { out.push(...(dest && /^[^/]+:/.test(dest.text) ? remote(`rsync to ${dest.text}`, `rsync:${dest.text}`) : [])); break; }
      if (files.length < 2) break;
      const d = path(dest);
      // Into an existing folder: the new thing is folder/name.
      const intoDir = d && (files.length > 2 || dest.text.endsWith("/") || (ctx.exists(d) && files.length === 2 && ctx.exists(posix.join(d, posix.basename(files[0].text)))));
      if (d && intoDir) for (const f of files.slice(0, -1)) { if (!f.dynamic && !f.glob) out.push(...fileEffect("write", posix.join(d, posix.basename(f.text)), ctx)); else out.push(...fileEffect("write", d, ctx)); }
      else out.push(...fileEffect("write", d, ctx));
      // A move or link keeps or replaces what was there, so birth time proves nothing.
      if (prog !== "cp") for (const e of out) e.fresh = false;
      if (prog === "mv") for (const f of files.slice(0, -1)) out.push(...fileEffect("delete", path(f), ctx).map((e) => ({ ...e, note: `moved to ${dest.text}` })));
      break;
    }
    case "rm": case "rmdir": case "unlink": case "trash": for (const w of argWords) if (!w.text.startsWith("-")) out.push(...fileEffect("delete", path(w), ctx)); break;

    // --- away from this machine ---
    case "gh": case "glab": {
      const a = split(solid, ["-R", "--repo", "-t", "--title", "-b", "--body", "-X", "--method", "-H", "--header", "--description", "-d", "--source", "--jq", "-q", "--json", "--add-topic", "-F", "-f", "--input", "--body-file", "--notes", "-n", "--base", "--head", "-B", "-l", "--label", "--visibility"]);
      const [noun, verb, what] = a.pos;
      if (noun === "api") {
        const method = (a.flags["-X"] ?? a.flags["--method"] ?? (a.has("-f", "-F", "--input", "--field", "--raw-field") ? "POST" : "GET")).toUpperCase();
        if (method !== "GET" && (verb !== "graphql" || args.some((x) => /\bmutation\b/.test(x)))) out.push(...remote(`${prog} api ${method} ${(verb ?? "").replace(/[^/]{32,}/g, "…")}`.trim(), `gh:api:${method}:${(verb ?? "").replace(/[^/]{32,}/g, "…")}`));
      } else if (/^(create|delete|edit|merge|close|comment|note|review|run|upload|transfer|rename|archive|fork|set|reopen|ready|approve)$/.test(verb ?? "") && noun !== "alias" && noun !== "config") {
        const on = what ?? a.flags["-R"] ?? a.flags["--repo"] ?? "";
        const vis = a.has("--public") || a.flags["--visibility"] === "public" ? " → public" : "";
        out.push(...remote(`${prog} ${noun} ${verb} ${on}${vis}`.trim(), `gh:${noun}:${verb}:${on}:${vis}:${what ? "" : c.cwd}`));
      }
      break;
    }
    case "vercel": case "vc": if (!sub || sub.startsWith("-") || /^(deploy|promote|rollback|alias|env|remove|rm|redeploy)$/.test(sub)) { if (!/^(ls|pull|list)$/.test(args[1] ?? "") && !args.includes("--version")) out.push(...remote(`vercel ${brief(solid, 50)}`.trim(), `vercel:${c.cwd}:${sub}:${args[1]}`)); } break;
    case "supabase": if (/^(db push|functions deploy|secrets set|migration up|link)/.test(solid.join(" ")) && !args.includes("--local")) out.push(...remote(`supabase ${brief(solid.slice(0, 3), 50)}`, `supabase:${c.cwd}:${solid.slice(0, 3)}`)); break;
    case "prisma": if (sub === "migrate" && args[1] === "deploy") out.push(...remote("prisma migrate deploy", `prisma:${c.cwd}`, "the target is whatever DATABASE_URL was")); break;
    case "aws": case "gcloud": case "az": {
      const verb = solid.filter((x) => !x.startsWith("-")).slice(0, 5).find((x) => /^(create|delete|put|update|deploy|cp|mv|rm|sync|mb|rb|run|start|stop|terminate|invoke|publish|send|attach|detach|set)(-|$)/.test(x));
      if (verb && !(verb === "cp" && !solid[solid.length - 1].startsWith("s3:"))) out.push(...remote(`${prog} ${brief(solid.filter((x) => !x.startsWith("-")).slice(0, 4), 80)}`, `${prog}:${solid.slice(0, 4)}`));
      break;
    }
    case "ssh": { const a = split(solid, ["-i", "-p", "-o", "-l", "-L", "-R", "-D", "-F", "-J"]); if (a.pos[0] && a.pos.length > 1) out.push(...remote(`ssh ${a.pos[0]}: ${brief(a.pos.slice(1), 60)}`, `ssh:${a.pos.join(" ")}`)); break; }
    case "scp": { const last = solid[solid.length - 1]; if (last && /^[^/]+:/.test(last)) out.push(...remote(`scp to ${last}`, `scp:${last}`)); break; }
    case "curl": {
      const a = split(solid, ["-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--json", "-F", "--form", "--form-string", "-o", "--output", "-u", "--user", "-A", "--user-agent", "-w", "--write-out", "-m", "--max-time", "-b", "-c", "--cookie", "-T", "--upload-file", "--url", "-e", "--retry", "--connect-timeout", "--data-urlencode"]);
      const file = a.flags["-o"] ?? a.flags["--output"];
      if (file) out.push(...fileEffect("write", resolvePath(file, c.cwd, ctx.home), ctx));
      const url = a.flags["--url"] ?? a.pos.find((x) => /^(https?:\/\/|[\w.-]+\.\w+\/|localhost)/.test(x));
      const method = (a.flags["-X"] ?? a.flags["--request"] ?? (a.has("-T", "--upload-file") ? "PUT" : a.has("-d", "--data", "--data-raw", "--data-binary", "--json", "-F", "--form", "--form-string", "--data-urlencode") && !a.has("-G", "--get") ? "POST" : "GET")).toUpperCase();
      const bare = url?.replace(/^https?:\/\//, "").replace(/^[^/@]*@/, "").replace(/[?#].*$/, "").replace(/[^/]{24,}/g, (x) => (x.includes(".") ? x : "…")); // ids and upload tokens
      if (bare && !/^(GET|HEAD|OPTIONS)$/.test(method) && !LOCAL.test(bare)) out.push(...remote(`curl ${method} ${bare}`, `curl:${method}:${bare}`));
      break;
    }
    default: break;
  }
  if (DEPLOY[prog]?.test(split(solid).pos[0] ?? "")) out.push(...remote(`${prog} ${brief(solid.slice(0, 4), 70)}`, `${prog}:${c.cwd}:${solid.slice(0, 4)}`));
  if (prog === "cargo" && /^(install|uninstall)$/.test(sub ?? "")) out.push(...packages("cargo", "cargo", split(solid, ["--git", "--version", "--path", "--features"]).pos.slice(1), (n) => ["cargo", "uninstall", n], sub === "uninstall"));
  if (background && !out.some((e) => e.cat === "running")) out.push({ op: "add", cat: "running", key: `process:${c.cwd}:${brief([prog, ...args], 60)}`, title: brief(words.map((w) => w.text), 70), probe: ["process", c.cwd ?? ""] });
  return out;
}

/** @param {string} src @param {string | null} cwd @param {Ctx} ctx @param {{ background?: boolean, venv?: boolean }} [st] @returns {Effect[]} */
export function shellEffects(src, cwd, ctx, st = {}) {
  /** @type {Effect[]} */
  const out = [];
  let venv = st.venv ?? false;
  const commands = parseShell(src, { cwd, home: ctx.home });
  commands.forEach((c, k) => {
    const w = c.words.map((x) => x.text);
    if ((w[0] === "source" || w[0] === ".") && /\/activate$/.test(w[1] ?? "")) venv = true;
    if (/^(bash|sh|zsh)$/.test(w[0] ?? "") && !w.some((x) => /^-\w*c$/.test(x)) && /^(curl|wget)$/.test(commands[k - 1]?.words[0]?.text ?? "") && /\|\s*(sudo\s+)?(ba|z)?sh\b/.test(src)) {
      const url = commands[k - 1].words.map((x) => x.text).find((x) => /^https?:/.test(x));
      if (url) out.push({ op: "add", cat: "packages", key: `installer:${url}`, title: `installer script  ${url.replace(/[?#].*$/, "")}`, note: "ran a script from the web; its docs should say how to uninstall" });
    }
    out.push(...commandEffects(c, ctx, { background: (st.background ?? false) && k === commands.length - 1, venv }));
  });
  return out;
}

const READS = /^(get|list|read|search|query|fetch|find|describe|view|show|check|count|suggest|lookup|download|export|explain|validate|preview|analyze|whoami|guide|status|wait|open|resolve|inspect|help)$/;
const WRITES = /^(create|update|delete|send|post|publish|add|remove|edit|write|reply|forward|merge|apply|execute|deploy|upload|set|patch|put|insert|move|copy|share|schedule|cancel|submit|trash|batch|run|invite|transition|assign|close|reopen|buy|pause|restore)$/;
// Servers that only act inside the agent app, the browser pane or the screen.
const LOCAL_SERVERS = /^(ccd_|visualize|claude_browser|claude_preview|claude-in-chrome|computer-use|terminal|mcp-registry|playwright|puppeteer|chrome-devtools|ide$|memory|sequential|filesystem|claude_code_ios|t3)|mem.search/i;


/** @param {string} tool mcp__server__tool @returns {Effect[]} */
export function connectorEffects(tool) {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m || LOCAL_SERVERS.test(m[1])) return [];
  if (m[1] === "scheduled-tasks") return /^(create|update)_/.test(m[2]) ? [{ op: "add", cat: "config", key: "scheduled-tasks", title: "scheduled agent tasks (created or changed)", note: "they run by themselves: review them in your agent app" }] : [];
  const tokens = m[2].replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]/).filter((t) => READS.test(t) || WRITES.test(t));
  const verb = tokens.find((t) => !/^(execute|run|batch)$/.test(t)) ?? tokens[0]; // "executeRead" reads
  if (!verb || !WRITES.test(verb)) return [];
  const server = /^[0-9a-f]{8}-/.test(m[1]) ? "connector" : m[1].replace(/^plugin_/, "");
  return remote(`${server}: ${m[2]}`, `mcp:${m[1]}:${m[2]}`);
}

/** @param {Action} a @param {Ctx} ctx @returns {Effect[]} */
export function actionEffects(a, ctx) {
  if (a.outcome === "blocked") return [];
  if (a.type === "tool") return a.outcome === "error" ? [] : connectorEffects(a.tool ?? "");
  if (a.type !== "shell") return a.outcome === "error" ? [] : fileEffect(a.type, resolvePath(a.path ?? "", a.cwd, ctx.home), ctx, a.created);
  const fx = shellEffects(a.command ?? "", a.cwd, ctx, { background: a.background });
  // "already installed" means it was there before the agent came.
  return /already installed|already satisfied/i.test(a.output) ? fx.filter((e) => e.cat !== "packages") : fx;
}
