import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_RULES_DOCUMENT, MAX_DOCUMENT_BYTES, normalizeRedirectRules, normalizeRulePath, resolveRulesForDeploy,
  installRulesFromCommit, serializeRedirectRules, sha256Hex, validateRulesDocument,
} from "./path-rules.mjs";

// Examples ported from sitebrew-platform packages/contracts/test/path-rules.test.ts.
const rule = (from = "/", to = "/cs", status = 301) => ({ from, to, status });
const ok = (rules) => { try { normalizeRedirectRules(rules); return true; } catch { return false; } };
const doc = (rules) => Buffer.from(`{"version":1,"rules":${serializeRedirectRules(normalizeRedirectRules(rules))}}\n`);

test("accepts every status", () => {
  for (const status of [200, 301, 302, 307, 308]) assert.deepEqual(normalizeRedirectRules([rule("/", "/cs", status)]), [rule("/", "/cs", status)]);
});
test("canonicalizes paths", () => {
  for (const [input, expected] of [["/CS", "/CS"], ["/cs/", "/cs/"], ["/%63s", "/cs"], ["/caf%C3%A9", "/caf%C3%A9"], ["/café", "/caf%C3%A9"],
    ["/a%20b", "/a%20b"], ["/file.html", "/file.html"], ["/", "/"]]) assert.equal(normalizeRulePath(input), expected);
});
test("sorts deterministically and fixes key order", () => {
  const input = [rule("/cs/", "/target"), rule("/CS", "/cs", 200), rule("/", "/cs")];
  assert.deepEqual(normalizeRedirectRules(input).map((r) => r.from), ["/", "/CS", "/cs/"]);
  assert.equal(serializeRedirectRules(normalizeRedirectRules([{ status: 301, to: "/%63s", from: "/" }])), '[{"from":"/","to":"/cs","status":301}]');
});
test("rejects unsafe paths on either side", () => {
  for (const path of ["", "cs", "https://example.com/cs", "//example.com/cs", "/a?b", "/a#b", "/a\\b", "/%2Fcs", "/%5ccs",
    "/a//b", "/a/./b", "/a/../b", "/%2e", "/a/%2E%2e/", "/%252e", "/%252f", "/%2563s", "/%25", "/%", "/%GG", "/%C0%AF", "/%ED%A0%80", "/\ud800",
    "/\n", "/%00", "/%7F", "/%C2%85", "/​", "/a*", "/a[0-9]", "/a{2}", "/(a)", "/a|b", "/^a$", "/a+b", "/%3f", "/%23",
    "/_sitebrew", "/_sitebrew/", "/_sitebrew/a", "/.sitebrew", "/.sitebrew/a", "/%5fsitebrew/a", "/_SITEBREW/a"]) {
    assert.equal(ok([rule(path, "/target")]), false, path);
    assert.equal(ok([rule("/source", path)]), false, path);
  }
});
test("rejects duplicate, self, chain and cycle rules", () => {
  for (const rules of [[rule("/", "/cs"), rule("/%63s", "/target")], [rule("/a", "/b"), rule("/%61", "/c")], [rule("/a", "/a")],
    [rule("/a", "/b"), rule("/b", "/a")], [rule("/a", "/b", 200), rule("/b", "/c", 308)],
    [rule("/a", "/b", 301), rule("/b", "/c", 200), rule("/c", "/d", 302)]]) assert.equal(ok(rules), false);
});
test("rejects malformed entries", () => {
  for (const input of [null, {}, [{ ...rule(), extra: true }], [rule("/", "/cs", 303)], [{ from: "/", to: "/cs" }]]) assert.equal(ok(input), false);
});
test("enforces count, serialized bytes and UTF-8 path caps", () => {
  const rules = Array.from({ length: 256 }, (_, i) => rule(`/a${i}`, "/target"));
  assert.equal(normalizeRedirectRules(rules).length, 256);
  assert.equal(ok([...rules, rule("/extra", "/target")]), false);
  assert.equal(normalizeRulePath("/" + "a".repeat(2047)).length, 2048);
  assert.throws(() => normalizeRulePath("/" + "a".repeat(2048)));
  assert.throws(() => normalizeRulePath("/" + "é".repeat(400)));
  assert.equal(ok(Array.from({ length: 60 }, (_, i) => rule(`/a${i}` + "a".repeat(1100), "/target"))), false);
  assert.equal(ok(Array.from({ length: 60 }, (_, i) => rule(`/a${i}` + "é".repeat(190), "/target"))), false);
});

test("document validation: canonical bytes only", () => {
  assert.equal(validateRulesDocument(EMPTY_RULES_DOCUMENT), EMPTY_RULES_DOCUMENT);
  const good = doc([rule("/b", "/x"), rule("/a", "/y", 200)]);
  assert.equal(validateRulesDocument(good), good);
  for (const bad of [
    '{"version":1,"rules":[]}', '{ "version": 1, "rules": [] }\n', '{"rules":[],"version":1}\n', '{"version":1,"rules":[],"nativeImport":true}\n',
    '{"version":2,"rules":[]}\n', '{"version":1,"rules":{}}\n', "[]\n", "null\n", "{\n", "",
    '{"version":1,"rules":[{"from":"/b","to":"/x","status":301},{"from":"/a","to":"/y","status":301}]}\n', // unsorted
    '{"version":1,"rules":[{"from":"/%63s","to":"/x","status":301}]}\n', // not canonical
    '{"version":1,"rules":[{"to":"/x","from":"/a","status":301}]}\n', // key order
    '{"version":1,"rules":[{"from":"/a","to":"/b","status":301},{"from":"/b","to":"/c","status":301}]}\n',
  ]) assert.throws(() => validateRulesDocument(Buffer.from(bad)), /path-rules|replica-path-rules/, bad);
  assert.throws(() => validateRulesDocument(Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 32)), /exceeds/);
  assert.throws(() => validateRulesDocument(Buffer.from([0x7b, 0xff, 0x7d])), /valid JSON/);
});

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "path-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "-q");
  mkdirSync(join(dir, "public"));
  return { dir, git, commit: () => { git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "c"); return git("rev-parse", "HEAD"); } };
}
const install = (dir, commit) => installRulesFromCommit({ commit, siteDir: join(dir, "public"), handoffPath: join(dir, "handoff.json"), cwd: dir, log() {} });

test("copier reads the committed blob, not the working tree, and discards a built document", (t) => {
  const { dir, commit } = repo(t);
  mkdirSync(join(dir, ".sitebrew"));
  writeFileSync(join(dir, ".sitebrew/replica-path-rules.json"), doc([rule("/a", "/b")]));
  writeFileSync(join(dir, ".sitebrew/static-import.json"), "{}");
  writeFileSync(join(dir, ".sitebrew/other.json"), "{}");
  const sha = commit();
  writeFileSync(join(dir, ".sitebrew/replica-path-rules.json"), "working tree edit after commit");
  mkdirSync(join(dir, "public/.sitebrew"));
  writeFileSync(join(dir, "public/.sitebrew/replica-path-rules.json"), "built by the site");
  writeFileSync(join(dir, "public/.sitebrew/keep.json"), "site output");
  const result = install(dir, sha);
  assert.deepEqual(readFileSync(join(dir, "public/.sitebrew/replica-path-rules.json")), doc([rule("/a", "/b")]));
  assert.equal(result.sha256, sha256Hex(doc([rule("/a", "/b")])));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "handoff.json"), "utf8")), { sourceCommit: sha, sha256: result.sha256 });
  assert.equal(existsSync(join(dir, "public/.sitebrew/static-import.json")), false);
  assert.equal(existsSync(join(dir, "public/.sitebrew/other.json")), false);
});

test("copier: no artifact discards the built document and records sha256 null", (t) => {
  const { dir, commit } = repo(t);
  const sha = commit();
  mkdirSync(join(dir, "public/.sitebrew"));
  writeFileSync(join(dir, "public/.sitebrew/replica-path-rules.json"), "built by the site");
  install(dir, sha);
  assert.equal(existsSync(join(dir, "public/.sitebrew/replica-path-rules.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "handoff.json"), "utf8")), { sourceCommit: sha, sha256: null });
});

test("copier rejects symlink, directory, malformed and wrong-commit inputs", (t) => {
  for (const make of [
    (dir) => { mkdirSync(join(dir, ".sitebrew")); writeFileSync(join(dir, "t.json"), EMPTY_RULES_DOCUMENT); symlinkSync("../t.json", join(dir, ".sitebrew/replica-path-rules.json")); },
    (dir) => { mkdirSync(join(dir, ".sitebrew/replica-path-rules.json"), { recursive: true }); writeFileSync(join(dir, ".sitebrew/replica-path-rules.json/x"), "x"); },
    (dir) => { mkdirSync(join(dir, "real")); writeFileSync(join(dir, "real/replica-path-rules.json"), EMPTY_RULES_DOCUMENT); symlinkSync("real", join(dir, ".sitebrew")); },
    (dir) => { mkdirSync(join(dir, ".sitebrew")); writeFileSync(join(dir, ".sitebrew/replica-path-rules.json"), '{"version":1,"rules":[],"x":1}\n'); },
    (dir) => { mkdirSync(join(dir, ".sitebrew")); writeFileSync(join(dir, ".sitebrew/replica-path-rules.json"), Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 32)); },
  ]) {
    const { dir, commit } = repo(t);
    make(dir);
    const sha = commit();
    assert.throws(() => install(dir, sha), /regular|canonical|version 1|exceeds|valid JSON/);
  }
  const { dir, commit } = repo(t);
  const first = commit();
  commit();
  assert.throws(() => install(dir, first), /not the source commit/);
});

test("deploy resolution: commit, sha, fallback and revalidation", (t) => {
  const { dir } = repo(t);
  const site = join(dir, "public"), commit = "c".repeat(40), body = doc([rule("/a", "/b")]);
  const handoff = (sha256, sourceCommit = commit) => JSON.stringify({ sourceCommit, sha256 });
  const put = (bytes) => { mkdirSync(join(site, ".sitebrew"), { recursive: true }); writeFileSync(join(site, ".sitebrew/replica-path-rules.json"), bytes); };
  assert.equal(resolveRulesForDeploy({ siteDir: site, handoff: handoff(null), expectedCommit: commit }).source, "generated-empty");
  put(body);
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(null), expectedCommit: commit }), /present although/);
  assert.equal(resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(body)), expectedCommit: commit }).source, "committed");
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(body)), expectedCommit: "d".repeat(40) }), /not the commit being deployed/);
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(body), "d".repeat(40)), expectedCommit: commit }), /not the commit being deployed/);
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff("0".repeat(64)), expectedCommit: commit }), /SHA-256 does not match/);
  for (const bad of ["", "{", "[]", '{"sourceCommit":"x","sha256":null}', JSON.stringify({ sourceCommit: commit })]) {
    assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: bad, expectedCommit: commit }), /handoff/);
  }
  const malformed = Buffer.from('{ "version": 1, "rules": [] }\n');
  put(malformed);
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(malformed)), expectedCommit: commit }), /canonical/);
  put(EMPTY_RULES_DOCUMENT);
  assert.equal(resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(EMPTY_RULES_DOCUMENT)), expectedCommit: commit }).source, "committed-empty");
  rmSync(join(site, ".sitebrew"), { recursive: true });
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(sha256Hex(body)), expectedCommit: commit }), /missing from the restored/);
  mkdirSync(join(dir, "elsewhere")); symlinkSync("../elsewhere", join(site, ".sitebrew"));
  assert.throws(() => resolveRulesForDeploy({ siteDir: site, handoff: handoff(null), expectedCommit: commit }), /regular directory/);
});
