// @ts-check
/** Masks secrets before anything is printed or written to a report. */

/** @type {[RegExp, string][]} */
const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  [/\b(sk|pk|rk)[-_](?:ant-|proj-|live[-_]|test[-_])?[A-Za-z0-9_-]{16,}/g, "[key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}/g, "[token]"],
  [/\bnpm_[A-Za-z0-9]{20,}|\bxox[abeprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bhf_[A-Za-z0-9]{20,}/g, "[token]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "[jwt]"],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "$1 [token]"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@'"]*:[^\s/@'"]+@/gi, "$1[login]@"],
  [/((?:api[-_]?key|access[-_]?key|secret|token|password|passwd|pwd|credential)[\w-]*["']?\s*(?:=|:|\s)\s*["']?)(?!\[)(?=[^\s"']*[\d$!@#%&*])[^\s"',;]{6,}/gi, "$1[secret]"],
  [/\b[\w.+-]+@[\w-]+\.[a-z]{2,}(?=[\s"',;>)]|$)/gi, "[email]"],
];

/** @param {string} s @param {string} [home] */
export function redact(s, home) {
  let out = s;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return home ? out.replaceAll(home, "~") : out;
}
