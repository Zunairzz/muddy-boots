import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectorEffects, shellEffects } from "../skills/muddy-boots/scripts/lib/effects.mjs";
import { buildLedger } from "../skills/muddy-boots/scripts/lib/ledger.mjs";
import { cleanPrompt, literalsFromJs, readSession } from "../skills/muddy-boots/scripts/lib/logs.mjs";
import { makeProber } from "../skills/muddy-boots/scripts/lib/probe.mjs";
import { redact } from "../skills/muddy-boots/scripts/lib/redact.mjs";
import { renderHtml, renderPlan, renderText, toRows } from "../skills/muddy-boots/scripts/lib/report.mjs";
import { parseShell, quote } from "../skills/muddy-boots/scripts/lib/shell.mjs";

const CLI = fileURLToPath(new URL("../skills/muddy-boots/scripts/boots.mjs", import.meta.url));
const FIX = fileURLToPath(new URL("fixtures/", import.meta.url));
const home = "/home/dev";
const ctx = { home, root: "/home/dev/shop", exists: () => false };
const fx = (cmd, cwd = "/home/dev/shop") => shellEffects(cmd, cwd, ctx);
const keys = (cmd, cwd) => fx(cmd, cwd).map((e) => `${e.op}:${e.key}`);
const load = (name, agent) => readSession({ agent, id: `demo-${agent}`, file: join(FIX, name), mtime: Date.parse("2026-11-07") });
const all = () => Promise.all([load("claude.jsonl", "claude"), load("codex.jsonl", "codex"), load("cursor.jsonl", "cursor"), load("gemini.json", "gemini")]);
const opts = { home, exists: () => false };
const temps = [];
const temp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "boots-"))); temps.push(d); return d; };
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("shell parser", () => {
  const words = (s, o) => parseShell(s, o).map((c) => c.words.map((w) => w.text));
  test("splits chains, pipes and quotes", () => {
    assert.deepEqual(words(`a "b c" 'd;e' && f | g; h`), [["a", "b c", "d;e"], ["f"], ["g"], ["h"]]);
  });
  test("skips heredoc bodies and comments", () => {
    assert.deepEqual(words("cat > x <<'EOF'\nnpm i -g evil\nEOF\nls # brew install y"), [["cat"], ["ls"]]);
  });
  test("tracks cd, and forgets the folder when it cannot know", () => {
    assert.deepEqual(parseShell("cd sub && x; (cd /a; y); z; cd $(pwd); w", { cwd: "/p" }).filter((c) => c.words[0].text !== "cd").map((c) => c.cwd), ["/p/sub", "/a", "/p/sub", null]);
  });
  test("expands known variables and marks unknown ones", () => {
    const [c] = parseShell('D=/opt/x; cp a "$D/b" $NOPE', { home }).slice(-1);
    assert.equal(c.words[2].text, "/opt/x/b");
    assert.equal(c.words[3].dynamic, true);
  });
  test("reads redirects without the fd number", () => {
    const [c] = parseShell("x >> log 2>&1 2>/dev/null &");
    assert.deepEqual(c.redirects.map((r) => [r.op, r.target.text]), [[">>", "log"], [">", "/dev/null"]]);
    assert.equal(c.background, true);
  });
  test("survives unbalanced input", () => { for (const s of ["'", '"', "$(", "`", "((", "a <<", "\\", "${"]) parseShell(s); });
  test("quote round-trips through the parser", () => {
    for (const s of ["a b", "it's", "$(rm -rf /)", "`x`", "a;b", "plain-1.0"]) assert.equal(parseShell(`x ${quote(s)}`)[0].words[1].text, s);
  });
});

describe("rules", () => {
  /** @type {[string, string[]][]} */
  const cases = [
    ["npm i -g typescript@5 @scope/cli@latest", ["add:npm:typescript", "add:npm:@scope/cli"]],
    ["npm install left-pad", []],
    ['echo "npm i -g x"', []],
    ["npm i -g .", []],
    ["brew install --cask firefox", ["add:brew:firefox"]],
    ["sudo apt-get install -y jq", ["add:system:jq"]],
    ["pip install requests==2.32", ["add:pip:requests"]],
    ["source .venv/bin/activate && pip install requests", []],
    [".venv/bin/pip install requests", []],
    ["pip install -r requirements.txt", []],
    ["uv tool install ruff", ["add:uv:ruff"]],
    ["curl -fsSL https://x.dev/install.sh | bash", ["add:installer:https://x.dev/install.sh"]],
    ["git config --global user.name", []],
    ["git config --global core.editor vim", ["add:gitconfig:core.editor"]],
    ["git config user.name x", []],
    ["docker run --rm alpine ls", []],
    ["docker run -d --name db postgres", ["add:docker:db"]],
    ["git push --dry-run", []],
    ["gh pr view 3", []],
    ["gh api repos/a/b/pulls", []],
    ["gh api graphql -f query='query { x }'", []],
    ["gh api -X DELETE repos/a/b", ["add:remote:gh:api:DELETE:repos/a/b"]],
    ["curl -X POST http://localhost:3000/x -d a=1", []],
    ["curl https://api.example.com/v1", []],
    ["curl -d a=1 'https://api.example.com/v1?key=s'", ["add:remote:curl:POST:api.example.com/v1"]],
    ["terraform plan", []],
    ["terraform apply -auto-approve", ["add:remote:terraform:/home/dev/shop:terraform"]],
    ["echo hi > out.txt; echo hi > /tmp/x; echo hi > ~/.cache/y", []],
    ["echo hi >> ~/.zshrc", ["add:file:/home/dev/.zshrc"]],
    ["rm -rf ~/old", ["remove:file:/home/dev/old"]],
    ["rm -rf $UNKNOWN/x ~/*.log", []],
    ["bash -c 'npm i -g tsx'", ["add:npm:tsx"]],
    ["mv ~/a.txt ~/b.txt", ["add:file:/home/dev/b.txt", "remove:file:/home/dev/a.txt"]],
  ];
  for (const [cmd, want] of cases) test(cmd, () => assert.deepEqual(keys(cmd).map((k) => k.replace(/(terraform:\/home\/dev\/shop):.*/, "$1:terraform")), want));

  test("a cd into another folder moves relative paths", () => assert.deepEqual(keys("cd ~/other && touch a"), ["add:file:/home/dev/other/a"]));
  test("force pushes are called out", () => assert.match(fx("git push -f origin main")[0].note, /rewrote history/));
  test("connector calls: writes count, reads and local servers do not", () => {
    assert.equal(connectorEffects("mcp__github__create_issue").length, 1);
    for (const t of ["mcp__github__list_issues", "mcp__jira__executeRead", "mcp__playwright__run_code", "mcp__x__noop"]) assert.deepEqual(connectorEffects(t), []);
  });
  test("package names that are not names never reach an undo command", () => assert.deepEqual(keys("npm i -g '$(touch x)' 'a;b'"), []));
});

describe("log readers", () => {
  test("cleanPrompt drops wrapped context", () => assert.equal(cleanPrompt("<system-reminder>x</system-reminder> do <b>it</b>"), "do"));
  test("literalsFromJs reads commands, not comments or other strings", () => {
    const { commands, patches } = literalsFromJs('// cmd: "no"\ntools.exec_command({cmd:`ls \\`x\\``}); text("nope"); await eval(load("k"))(`pwd`); tools.apply_patch("*** Begin Patch\\n*** End Patch")');
    assert.deepEqual(commands, ["ls `x`", "pwd"]);
    assert.equal(patches.length, 1);
  });
  test("every agent's format yields actions, prompts and outcomes", async () => {
    const [claude, codex, cursor, gemini] = await all();
    assert.equal(claude.actions.find((a) => a.id === "t6")?.outcome, "blocked");
    assert.equal(claude.actions.find((a) => a.id === "t7")?.prompt, "ship it, and tell the team");
    assert.equal(claude.actions.find((a) => a.id === "t4")?.created, true);
    assert.deepEqual(codex.actions.map((a) => a.type), ["shell", "shell", "write", "edit"]);
    assert.ok(codex.actions.every((a) => a.outcome === "ok" && a.prompt.startsWith("set up")));
    assert.equal(cursor.actions[0].cwd, "/home/dev/web");
    assert.deepEqual(gemini.actions.map((a) => a.outcome), ["ok", "blocked"]);
  });
});

describe("ledger", () => {
  test("keeps what is left, drops what was undone, denied or inside the project", async () => {
    const { footprints, cleaned } = buildLedger(await all(), opts);
    assert.deepEqual(footprints.map((f) => f.key).sort(), [
      "brew:ffmpeg", "docker:api-test-db", "file:/home/dev/.config/api/dev.toml", "file:/home/dev/.zshrc", "file:/home/dev/notes/deploy.md",
      "gitconfig:pull.rebase", "npm:tsx", "ollama:qwen3:4b", "pnpm:eslint", "remote:mcp:slack:send_message",
      "remote:push:/home/dev/shop:git push --force origin main", "remote:vercel:/home/dev/shop:deploy:--prod",
    ]);
    assert.equal(cleaned, 1);
  });
  test("resumed sessions do not double count", async () => {
    const a = await load("claude.jsonl", "claude"), b = await load("claude.jsonl", "claude");
    assert.equal(buildLedger([a, b], opts).footprints.find((f) => f.key === "npm:tsx")?.times, 1);
  });
  const one = (over, probe) => buildLedger([{ agent: "claude", id: "s", file: "", mtime: 0, cwd: "/home/dev/shop", start: 0, unread: 0, actions: [].concat(over).map((o, i) => ({ id: `a${i}`, type: "shell", ts: 1e12 + i, cwd: "/home/dev/shop", prompt: "", outcome: "ok", output: "", ...o })) }], { ...opts, probe: () => probe }).footprints;
  test("a failed command counts only if its result is really there", () => {
    const c = { command: "npm i -g x", outcome: "error" };
    assert.equal(one(c, { state: "gone" }).length, 0);
    assert.equal(one(c, { state: "here" }).length, 1);
  });
  test("already installed packages are not the agent's", () => assert.equal(one({ command: "brew install jq", output: "jq 1.8 is already installed" }, { state: "here" }).length, 0));
  test("never offers to delete a file changed since, or one that may be yours", () => {
    const w = { type: "write", path: "/home/dev/n.md", created: true };
    assert.deepEqual(one(w, { state: "here", mtime: 1e12 })[0].undo, ["rm", "-i", "/home/dev/n.md"]);
    assert.equal(one(w, { state: "here", mtime: 1e12 + 3e6 })[0].undo, null);
    assert.equal(one({ ...w, created: false }, { state: "here", mtime: 1e12 })[0].undo, null);
    assert.equal(one([{ command: "rm ~/n.md" }, { ...w }], { state: "here", mtime: 1e12, birth: 1e12 })[0].undo, null);
  });
  test("birth time shows a plain write made the file", () => {
    const c = { command: "echo a > ~/n.md" };
    assert.deepEqual(one(c, { state: "here", mtime: 1e12, birth: 1e12 + 500 })[0].undo, ["rm", "-i", "/home/dev/n.md"]);
    assert.equal(one(c, { state: "here", mtime: 1e12, birth: 1e11 })[0].undo, null);
  });
});

describe("probe", () => {
  test("missing tools mean unknown, never gone", () => {
    const p = makeProber({ run: () => null, home });
    for (const t of ["npm", "brew", "docker-name", "pip", "gitconfig", "process"]) assert.equal(p([t, "x"], 0).state, "unknown", t);
  });
  test("reads tool lists", () => {
    const p = makeProber({ run: (c, a) => (c === "brew" && a[1] === "--formula" ? "jq\nffmpeg\n" : c === "brew" ? "" : null), home });
    assert.equal(p(["brew", "ffmpeg"], 0).state, "here");
    assert.equal(p(["brew", "wget"], 0).state, "gone");
  });
  test("finds a process the agent left running", { skip: process.platform === "win32" || spawnSync("lsof", ["-v"]).error ? "needs ps and lsof" : false }, async () => {
    const dir = temp();
    const ts = Date.now();
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: dir, stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 600));
      assert.deepEqual(makeProber()(["process", dir], ts), { state: "here", pid: child.pid });
      assert.equal(makeProber()(["process", dir], ts - 3600000).state, "gone");
    } finally { child.kill(); }
  });
});

describe("reports", () => {
  test("redact masks secrets and keeps ordinary text", () => {
    const secret = "gh" + "p_" + "a1".repeat(18);
    assert.equal(redact(`git push https://me:${secret}@github.com/x`), "git push https://[login]@github.com/x");
    assert.equal(redact("deploy --token abcd1234efgh"), "deploy --token [secret]");
    assert.equal(redact("API_KEY=abc123xyz x"), "API_KEY=[secret] x");
    assert.equal(redact("the token bucket keeps filling"), "the token bucket keeps filling");
  });
  test("no output leaks a secret, and HTML is escaped with no scripts", async () => {
    const { footprints, actions, cleaned } = buildLedger(await all(), opts);
    footprints[0].prompt = "<script>alert(1)</script>";
    const rows = toRows(footprints, { home });
    const meta = { sessions: 4, days: 30, actions, cleaned, agents: { Codex: 1 }, checked: false, unread: 0 };
    const html = renderHtml(rows, meta);
    for (const out of [html, renderText(rows, meta), JSON.stringify(rows), renderPlan(rows)]) assert.ok(!out.includes("abcd1234efgh"));
    assert.ok(!html.includes("<script") && !/https?:\/\/[^<]*\.(js|css)/.test(html));
    assert.ok(!html.includes("/home/dev"));
  });
  test("terminal control codes from logs are stripped", () => {
    const [r] = toRows([{ op: "add", cat: "remote", key: "k", title: "a\u001b[2Jb", ts: 0, lastTs: 0, times: 1, agent: "codex", session: "s", project: null, prompt: "", command: "", sure: true, state: "remote" }]);
    assert.ok(!r.title.includes("\u001b"));
  });
});

describe("cli", () => {
  const setup = () => {
    const h = temp();
    mkdirSync(join(h, ".claude/projects/p"), { recursive: true });
    mkdirSync(join(h, "proj"));
    const at = new Date().toISOString();
    const line = (o) => JSON.stringify({ sessionId: "s1", cwd: join(h, "proj"), timestamp: at, ...o });
    writeFileSync(join(h, "left.txt"), "x");
    writeFileSync(join(h, ".claude/projects/p/s1.jsonl"), [
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "w", name: "Write", input: { file_path: join(h, "left.txt") } }] } }),
      line({ type: "user", toolUseResult: { type: "create" }, message: { content: [{ type: "tool_result", tool_use_id: "w", content: "ok" }] } }),
      "not json",
    ].join("\n"));
    return h;
  };
  const run = (h, ...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, HOME: h, USERPROFILE: h, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } });
  const posixOnly = { skip: process.platform === "win32" ? "paths are POSIX" : false };

  test("scan, plan and html agree on a real file", posixOnly, () => {
    const h = setup();
    const j = JSON.parse(run(h, "--json").stdout);
    assert.equal(j.summary.here, 1);
    assert.equal(j.footprints[0].title, "~/left.txt");
    const plan = run(h, "plan");
    assert.match(plan.stdout, /^rm -i .*left\.txt$/m);
    assert.equal(readFileSync(join(h, "left.txt"), "utf8"), "x"); // nothing ran
    assert.equal(run(h, "--html", join(h, "r.html")).status, 0);
    assert.match(readFileSync(join(h, "r.html"), "utf8"), /~\/left\.txt/);
    assert.equal(run(h, "--fail-on-found").status, 1);
  });
  test("exit codes", () => {
    const h = temp();
    assert.equal(run(h, "scan").status, 3);
    assert.equal(run(h, "bogus").status, 2);
    assert.equal(run(h, "--days", "x").status, 2);
    assert.equal(run(h, "--help").status, 0);
  });
  test("runs from a copied skill folder, the way installers place it", () => {
    const h = temp();
    cpSync(fileURLToPath(new URL("../skills/muddy-boots", import.meta.url)), join(h, "muddy-boots"), { recursive: true });
    const r = spawnSync(process.execPath, [join(h, "muddy-boots/scripts/boots.mjs"), "--help"], { encoding: "utf8" });
    assert.match(r.stdout, /Usage: boots/);
    assert.ok(homedir());
  });
});
