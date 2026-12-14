/**
 * Path-rules artifact (`.sitebrew/replica-path-rules.json`): the one validator
 * and the one copier. Ported from sitebrew-platform
 * `packages/contracts/src/path-rules.ts` (normalizeRulePath,
 * normalizeRedirectRules, serializeRedirectRules) and the reader in
 * `packages/workers/serving/src/replica-path-rules.js`; never imported from
 * the platform at run time. Node built-ins only.
 *
 * This file is also pasted verbatim into the credential-free build steps of
 * `build.yml` and `sitebrew.yml` (a reusable workflow cannot check out its own
 * scripts without an OIDC token); `path-rules-workflow.test.mjs` fails when a
 * copy drifts. Keep it free of anything but `node:` imports and `export`s.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";

export const PATH_RULES_ARTIFACT = ".sitebrew/replica-path-rules.json";
export const MAX_REDIRECT_RULES = 256;
export const MAX_REDIRECT_RULES_BYTES = 64 * 1024;
export const MAX_RULE_PATH_BYTES = 2048;
export const MAX_DOCUMENT_BYTES = MAX_REDIRECT_RULES_BYTES + '{"version":1,"rules":}\n'.length;
export const EMPTY_RULES_DOCUMENT = Buffer.from('{"version":1,"rules":[]}\n');
const STATUSES = new Set([200, 301, 302, 307, 308]);
const bytes = (value) => Buffer.byteLength(value, "utf8");

/** One NFC, UTF-8 percent-escaped URI spelling, preserving case and final slash. */
export function normalizeRulePath(value) {
  if (typeof value !== "string" || bytes(value) > MAX_RULE_PATH_BYTES || !value.startsWith("/") || /[?#\\]/.test(value) || /%2f|%5c/i.test(value)) {
    throw new Error("Expected a same-site absolute path without encoded separators");
  }
  let decoded;
  try { decoded = decodeURIComponent(value).normalize("NFC"); }
  catch { throw new Error("Malformed path encoding"); }
  if (/[\p{Cc}\p{Cf}%\\?#*[\]{}()^$|+]/u.test(decoded) || decoded.includes("//") || decoded.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Ambiguous path or wildcard/regex syntax");
  }
  if (/^\/(?:_sitebrew|\.sitebrew)(?:\/|$)/i.test(decoded)) throw new Error("Reserved platform namespace");
  let canonical;
  try {
    canonical = decoded.split("/").map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
  } catch { throw new Error("Malformed Unicode path"); }
  if (bytes(canonical) > MAX_RULE_PATH_BYTES) throw new Error("Path exceeds 2048 UTF-8 bytes");
  return canonical;
}

/** Serialize normalized rules with a fixed key order. */
export function serializeRedirectRules(rules) {
  return JSON.stringify(rules.map(({ from, to, status }) => ({ from, to, status })));
}

/** Full replacement, sorted by canonical source. */
export function normalizeRedirectRules(input) {
  if (!Array.isArray(input) || input.length > MAX_REDIRECT_RULES) throw new Error("Rules must be an array of at most 256 entries");
  for (const rule of input) {
    const keys = rule && typeof rule === "object" && !Array.isArray(rule) ? Object.keys(rule).sort().join() : "";
    if (keys !== "from,status,to" || typeof rule.from !== "string" || typeof rule.to !== "string" || !STATUSES.has(rule.status)) {
      throw new Error("Each rule must be exactly {from, to, status} with status 200/301/302/307/308");
    }
  }
  if (bytes(JSON.stringify(input)) > MAX_REDIRECT_RULES_BYTES) throw new Error("Rules exceed 64 KiB");
  const normalized = input.map((rule) => ({ from: normalizeRulePath(rule.from), to: normalizeRulePath(rule.to), status: rule.status }));
  const sources = new Set(normalized.map((rule) => rule.from));
  if (sources.size !== normalized.length) throw new Error("Duplicate normalized source");
  if (normalized.some((rule) => sources.has(rule.to))) throw new Error("Self-rules, cycles and chains are forbidden");
  normalized.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  if (bytes(serializeRedirectRules(normalized)) > MAX_REDIRECT_RULES_BYTES) throw new Error("Rules exceed 64 KiB");
  return normalized;
}

export const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");

/**
 * Semantic validation of the stored document: size bound, exactly
 * `version`+`rules`, version 1, valid rules, and bytes equal to
 * serialize(normalize(rules)) in the platform compiler's envelope.
 * Returns the (unchanged) bytes; throws otherwise.
 */
export function validateRulesDocument(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_DOCUMENT_BYTES) throw new Error(`${PATH_RULES_ARTIFACT} exceeds ${MAX_DOCUMENT_BYTES} bytes`);
  let value;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)); }
  catch { throw new Error(`${PATH_RULES_ARTIFACT} is not valid JSON`); }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== "rules,version" || value.version !== 1) {
    throw new Error(`${PATH_RULES_ARTIFACT} must have exactly version 1 and rules`);
  }
  let rules;
  try { rules = normalizeRedirectRules(value.rules); }
  catch (error) { throw new Error(`${PATH_RULES_ARTIFACT} has invalid rules: ${error.message}`); }
  if (!buffer.equals(Buffer.from(`{"version":1,"rules":${serializeRedirectRules(rules)}}\n`))) {
    throw new Error(`${PATH_RULES_ARTIFACT} is not in canonical form`);
  }
  return buffer;
}

function lstatOrNull(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/** Bounded read of a regular, non-symlink file below a regular directory. */
export function readRegularFile(path, limit) {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`${path} must be a regular file, not a symlink`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} must be a regular file`);
    const buffer = Buffer.alloc(limit + 1);
    let length = 0, count;
    while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count;
    if (length > limit) throw new Error(`${path} exceeds ${limit} bytes`);
    return buffer.subarray(0, length);
  } finally { closeSync(fd); }
}

/** The installed document under `<siteDir>/.sitebrew/`, or null when absent. */
export function readInstalledRules(siteDir) {
  const directory = lstatOrNull(`${siteDir}/.sitebrew`);
  if (!directory) return null;
  if (!directory.isDirectory()) throw new Error(`${siteDir}/.sitebrew must be a regular directory, not a symlink`);
  if (!lstatOrNull(`${siteDir}/${PATH_RULES_ARTIFACT}`)) return null;
  return readRegularFile(`${siteDir}/${PATH_RULES_ARTIFACT}`, MAX_DOCUMENT_BYTES);
}

/**
 * Copier (credential-free build job): read the artifact as a regular git blob
 * of `commit`, validate it, and install it at `<siteDir>/.sitebrew/…`. Whatever
 * the site build left at that path is discarded first. Nothing else from the
 * repository's `.sitebrew/` is copied. Writes the cache handoff record.
 */
export function installRulesFromCommit({ commit, siteDir, handoffPath, cwd = ".", log = console.log }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("invalid source commit");
  const git = (args, maxBuffer = 1 << 20) => execFileSync("git", args, { cwd, maxBuffer, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] });
  const head = git(["rev-parse", "HEAD"]).toString().trim();
  if (head !== commit) throw new Error(`checkout is at ${head}, not the source commit ${commit}`);
  const entry = (path) => {
    const out = git(["ls-tree", "-z", commit, "--", path]).toString();
    return out ? out.replace(/\0$/, "").match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s)?.slice(1) : null;
  };
  const parent = entry(".sitebrew");
  if (parent && parent[0] !== "040000") throw new Error(".sitebrew must be a regular directory, not a symlink");
  const found = parent ? entry(PATH_RULES_ARTIFACT) : null;

  // Discard anything the site build produced there (a symlinked parent is replaced, never followed).
  const built = lstatOrNull(`${siteDir}/.sitebrew`);
  if (built && !built.isDirectory()) rmSync(`${siteDir}/.sitebrew`, { force: true });
  rmSync(`${siteDir}/${PATH_RULES_ARTIFACT}`, { recursive: true, force: true });

  let sha256 = null;
  if (found) {
    const [mode, type, oid] = found;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new Error(`${PATH_RULES_ARTIFACT} must be a regular file, not a symlink`);
    const size = Number(git(["cat-file", "-s", oid]).toString());
    if (!(size <= MAX_DOCUMENT_BYTES)) throw new Error(`${PATH_RULES_ARTIFACT} exceeds ${MAX_DOCUMENT_BYTES} bytes`);
    const document = validateRulesDocument(git(["cat-file", "blob", oid], MAX_DOCUMENT_BYTES + 1));
    mkdirSync(`${siteDir}/.sitebrew`, { recursive: true });
    writeFileSync(`${siteDir}/${PATH_RULES_ARTIFACT}`, document);
    sha256 = sha256Hex(document);
    log(`installed ${PATH_RULES_ARTIFACT} from ${commit} (sha256 ${sha256})`);
  } else {
    log(`${commit} has no ${PATH_RULES_ARTIFACT}; the deploy will write the generated empty document`);
  }
  writeFileSync(handoffPath, JSON.stringify({ sourceCommit: commit, sha256 }) + "\n");
  return { sourceCommit: commit, sha256 };
}

/**
 * Deploy side: recompute commit and SHA-256 against the handoff, then validate
 * the restored document again. Returns the bytes to publish and where they came
 * from; a missing artifact yields the generated empty document.
 */
export function resolveRulesForDeploy({ siteDir, handoff, expectedCommit }) {
  let record;
  try { record = JSON.parse(Buffer.isBuffer(handoff) ? handoff.toString("utf8") : handoff); }
  catch { throw new Error("path-rules handoff is not valid JSON"); }
  if (!record || Object.keys(record).sort().join() !== "sha256,sourceCommit" || !/^[0-9a-f]{40}$/.test(record.sourceCommit ?? "") ||
      !(record.sha256 === null || /^[0-9a-f]{64}$/.test(record.sha256 ?? ""))) {
    throw new Error("path-rules handoff is malformed");
  }
  if (record.sourceCommit !== String(expectedCommit).toLowerCase()) {
    throw new Error(`path-rules handoff is for ${record.sourceCommit}, not the commit being deployed (${expectedCommit})`);
  }
  const installed = readInstalledRules(siteDir);
  if (record.sha256 === null) {
    if (installed) throw new Error(`${PATH_RULES_ARTIFACT} is present although the commit has none`);
    return { bytes: EMPTY_RULES_DOCUMENT, source: "generated-empty", sha256: sha256Hex(EMPTY_RULES_DOCUMENT) };
  }
  if (!installed) throw new Error(`${PATH_RULES_ARTIFACT} is missing from the restored build output`);
  if (sha256Hex(installed) !== record.sha256) throw new Error(`${PATH_RULES_ARTIFACT} SHA-256 does not match the handoff`);
  validateRulesDocument(installed);
  return { bytes: installed, source: installed.equals(EMPTY_RULES_DOCUMENT) ? "committed-empty" : "committed", sha256: record.sha256 };
}

/** Entry point of the build-job step (see build.yml / sitebrew.yml). */
export function installRulesCli(env) {
  const { SOURCE_COMMIT, SITE_DIR = "public", PATH_RULES_HANDOFF = ".path-rules-handoff.json" } = env;
  installRulesFromCommit({ commit: SOURCE_COMMIT, siteDir: SITE_DIR, handoffPath: PATH_RULES_HANDOFF });
}
