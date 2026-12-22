// @ts-check
/**
 * A small shell reader. It never runs anything: it splits a command line into
 * simple commands with their words, redirects and folder, so the rules in
 * effects.mjs can tell `npm i -g x` from `echo "npm i -g x"`.
 */
import { homedir } from "node:os";
import { posix } from "node:path";

/**
 * @typedef {{ text: string, dynamic: boolean, glob: boolean }} Word
 *   dynamic: contains a variable or $(...) we could not resolve
 * @typedef {{ op: string, target: Word }} Redirect
 * @typedef {{ words: Word[], redirects: Redirect[], background: boolean, cwd: string | null }} Command
 *   cwd is null once a `cd` went somewhere we cannot know
 */

const KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "time"]);

/** @param {string} src @param {number} i index of the opening "(" @returns {number} index after the matching ")" */
function skipParens(src, i) {
  let depth = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "'") { const e = src.indexOf("'", i + 1); if (e < 0) return src.length; i = e; }
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

/**
 * @param {string} src
 * @param {{ cwd?: string | null, home?: string, vars?: Record<string, string> }} [opts]
 * @returns {Command[]}
 */
export function parseShell(src, opts = {}) {
  const home = opts.home ?? homedir();
  /** @type {Record<string, string>} */
  const vars = { HOME: home, ...opts.vars };
  /** @type {string | null} */
  let cwd = opts.cwd ?? null;
  /** @type {(string | null)[]} */
  const cwdStack = [];
  /** @type {Command[]} */
  const out = [];
  /** @type {{ delim: string, strip: boolean }[]} */
  let heredocs = [];

  /** @type {Word[]} */
  let words = [];
  /** @type {Redirect[]} */
  let redirects = [];
  /** @type {string | null} */
  let pendingOp = null;
  let buf = "", started = false, dynamic = false, glob = false, quoted = false;

  const endWord = () => {
    if (!started) return;
    /** @type {Word[]} */
    let made = [{ text: buf, dynamic, glob }];
    const brace = !quoted && !dynamic && /^([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)$/.exec(buf);
    if (brace) made = brace[2].split(",").map((x) => ({ text: brace[1] + x + brace[3], dynamic, glob }));
    if (pendingOp === "<<" || pendingOp === "<<-") heredocs.push({ delim: buf, strip: pendingOp === "<<-" });
    else if (pendingOp) redirects.push({ op: pendingOp, target: made[0] });
    else words.push(...made);
    pendingOp = null;
    buf = ""; started = dynamic = glob = quoted = false;
  };

  const endCommand = (background = false) => {
    endWord();
    pendingOp = null;
    while (words.length && KEYWORDS.has(words[0].text)) words.shift();
    while (words.length) {
      const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(words[0].text);
      if (!m) break;
      if (words.length === 1 && !words[0].dynamic) vars[m[1]] = m[2];
      else if (words.length === 1) delete vars[m[1]];
      words.shift();
    }
    if (words[0]?.text === "export") {
      for (const w of words.slice(1)) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w.text);
        if (m && !w.dynamic) vars[m[1]] = m[2];
      }
    }
    if (words.length || redirects.length) {
      out.push({ words, redirects, background, cwd });
      if (words[0]?.text === "cd" || words[0]?.text === "pushd") {
        const to = words.slice(1).find((w) => !w.text.startsWith("-") || w.text === "-");
        if (!to) cwd = home;
        else if (to.dynamic || to.glob || to.text === "-") cwd = null;
        else cwd = resolvePath(to.text, cwd, home);
      }
    }
    words = []; redirects = [];
  };

  const expand = (/** @type {number} */ i) => {
    // src[i] is "$": returns the index after the expansion
    const rest = src.slice(i);
    if (rest.startsWith("$(")) { dynamic = true; started = true; buf += "$(…)"; return skipParens(src, i + 1); }
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
    if (m) {
      const name = m[1] ?? m[2];
      started = true;
      if (Object.hasOwn(vars, name)) buf += vars[name];
      else { buf += m[0]; dynamic = true; }
      return i + m[0].length;
    }
    started = true;
    if (/^\$[{\d@*#?!$-]/.test(rest)) {
      dynamic = true;
      const end = rest[1] === "{" ? src.indexOf("}", i) : i + 1;
      buf += "$…";
      return end < 0 ? src.length : end + 1;
    }
    buf += "$";
    return i + 1;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      buf += src[i + 1] ?? ""; started = true; quoted = true; i += 2; continue;
    }
    if (c === "'") {
      let e = src.indexOf("'", i + 1);
      if (e < 0) e = src.length;
      buf += src.slice(i + 1, e); started = quoted = true; i = e + 1; continue;
    }
    if (c === '"') {
      started = quoted = true; i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && /["\\$`\n]/.test(src[i + 1] ?? "")) { if (src[i + 1] !== "\n") buf += src[i + 1]; i += 2; }
        else if (src[i] === "$") i = expand(i);
        else if (src[i] === "`") { dynamic = true; const e = src.indexOf("`", i + 1); i = e < 0 ? src.length : e + 1; }
        else buf += src[i++];
      }
      i++; continue;
    }
    if (c === "$") { i = expand(i); continue; }
    if (c === "`") { dynamic = started = true; const e = src.indexOf("`", i + 1); i = e < 0 ? src.length : e + 1; continue; }
    if (c === "#" && !started) { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); i++; continue; }
    if (c === "\n") {
      endCommand(); i++;
      for (const h of heredocs) {
        while (i < src.length) {
          let e = src.indexOf("\n", i);
          if (e < 0) e = src.length;
          const line = src.slice(i, e);
          i = e + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      heredocs = [];
      continue;
    }
    if (c === ";") { endCommand(); i++; continue; }
    if (c === "|") { endCommand(); i += src[i + 1] === "|" || src[i + 1] === "&" ? 2 : 1; continue; }
    if (c === "&") {
      if (src[i + 1] === "&") { endCommand(); i += 2; continue; }
      if (src[i + 1] === ">") { endWord(); pendingOp = src[i + 2] === ">" ? ">>" : ">"; i += pendingOp.length + 1; continue; }
      endCommand(true); i++; continue;
    }
    if (c === "(") {
      if (started) { i = skipParens(src, i); dynamic = true; continue; } // array or function definition
      endCommand(); cwdStack.push(cwd); i++; continue;
    }
    if (c === ")") { endCommand(); if (cwdStack.length) cwd = cwdStack.pop() ?? null; i++; continue; }
    if (c === "<" || c === ">") {
      if (src[i + 1] === "(") { endWord(); started = dynamic = true; i = skipParens(src, i + 1); continue; }
      const fd = started && !quoted && /^\d$/.test(buf) ? buf : "";
      if (fd) { buf = ""; started = false; } else endWord();
      const m = /** @type {RegExpExecArray} */ (/^(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.exec(src.slice(i)));
      i += m[0].length;
      if (m[0] === ">&" || m[0] === "<&") {
        const d = /^(\d|-)/.exec(src.slice(i));
        if (d) { i += d[0].length; continue; }
        pendingOp = m[0] === ">&" ? ">" : "<"; continue;
      }
      pendingOp = m[0] === ">|" ? ">" : m[0] === "<<<" ? "<" : m[0];
      continue;
    }
    if (c === "*" || c === "?" || c === "[") glob = true;
    buf += c; started = true; i++;
  }
  endCommand();
  return out;
}

/**
 * Absolute path for a word, or null when the folder is unknown.
 * @param {string} p @param {string | null} cwd @param {string} [home]
 */
export function resolvePath(p, cwd, home = homedir()) {
  if (p === "~") return home;
  if (p.startsWith("~/")) return posix.join(home, p.slice(2));
  if (p.startsWith("/")) return posix.normalize(p).replace(/(.)\/$/, "$1");
  if (!cwd) return null;
  return posix.join(cwd, p).replace(/(.)\/$/, "$1");
}

/** Quote a value so a shell reads it as one literal word. @param {string} s */
export function quote(s) {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
