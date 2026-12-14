import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pushRawCanary } from "./promote-raw-canary.mjs";
import { previewHost, verifyRawPreview } from "./verify-raw-preview.mjs";

const fixtureDir = fileURLToPath(new URL("../fixtures/raw-canary", import.meta.url));
const git = (args, opts) => execFileSync("git", args, { encoding: "utf8", ...opts }).trim();

test("pushRawCanary creates the raw branch from canary/promote, swaps in the fixture, keeps workflows", async () => {
  const bare = await mkdtemp(join(tmpdir(), "bare-"));
  const clone = await mkdtemp(join(tmpdir(), "clone-"));
  try {
    git(["init", "-q", "--bare", "-b", "main", bare]);
    git(["init", "-q", "-b", "canary/promote", clone]);
    git(["config", "user.email", "t@example.com"], { cwd: clone });
    git(["config", "user.name", "t"], { cwd: clone });
    await mkdir(join(clone, ".github/workflows"), { recursive: true });
    await mkdir(join(clone, "static"), { recursive: true });
    await writeFile(join(clone, ".github/workflows/build.yml"), "uses: x/build.yml@candidate\n");
    await writeFile(join(clone, "static/hugo-only.txt"), "hugo\n");
    git(["add", "-A"], { cwd: clone });
    git(["commit", "-q", "-m", "seed"], { cwd: clone });
    git(["remote", "add", "origin", bare], { cwd: clone });
    git(["push", "-q", "origin", "canary/promote"], { cwd: clone });
    git(["push", "-q", "origin", "canary/promote:main"], { cwd: clone });

    const sha1 = pushRawCanary({ dir: clone, fixtureDir, candidateSha: "aaa" });
    assert.equal(git(["rev-parse", "canary/promote-raw"], { cwd: bare }), sha1);
    const files = git(["ls-tree", "-r", "--name-only", sha1], { cwd: bare }).split("\n").sort();
    assert.deepEqual(files, [
      ".github/workflows/build.yml",
      ".sitebrew/raw-static.json",
      ".sitebrew/replica-path-rules.json",
      ".sitebrew/source-manifest.json",
      ".sitebrew/static-import.json",
      "static/assets/blob.bin",
      "static/favicon.ico",
      "static/index.html",
    ]);
    assert.equal(git(["show", `${sha1}:.github/workflows/build.yml`], { cwd: bare }), "uses: x/build.yml@candidate");
    assert.match(git(["log", "-1", "--format=%s", sha1], { cwd: bare }), /raw sitebrew-site-actions@aaa/);

    const sha2 = pushRawCanary({ dir: clone, fixtureDir, candidateSha: "bbb" });
    assert.notEqual(sha2, sha1);
    assert.equal(git(["rev-list", "--count", `${sha1}..${sha2}`], { cwd: bare }), "1");
  } finally {
    await rm(clone, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
  }
});

test("pushRawCanary: extra static/.gitkeep on main does not leak into the merge tree", async () => {
  const bare = await mkdtemp(join(tmpdir(), "bare-"));
  const clone = await mkdtemp(join(tmpdir(), "clone-"));
  try {
    git(["init", "-q", "--bare", "-b", "main", bare]);
    git(["init", "-q", "-b", "canary/promote", clone]);
    git(["config", "user.email", "t@example.com"], { cwd: clone });
    git(["config", "user.name", "t"], { cwd: clone });
    await mkdir(join(clone, ".github/workflows"), { recursive: true });
    await writeFile(join(clone, ".github/workflows/build.yml"), "uses: x/build.yml@candidate\n");
    git(["add", "-A"], { cwd: clone });
    git(["commit", "-q", "-m", "seed"], { cwd: clone });
    git(["remote", "add", "origin", bare], { cwd: clone });
    git(["push", "-q", "origin", "canary/promote"], { cwd: clone });
    // main moves on after the merge base and adds static/.gitkeep
    git(["checkout", "-q", "-b", "main"], { cwd: clone });
    await mkdir(join(clone, "static"), { recursive: true });
    await writeFile(join(clone, "static/.gitkeep"), "");
    git(["add", "-A"], { cwd: clone });
    git(["commit", "-q", "-m", "ship empty static"], { cwd: clone });
    git(["push", "-q", "origin", "main"], { cwd: clone });
    git(["checkout", "-q", "canary/promote"], { cwd: clone });

    const sha = pushRawCanary({ dir: clone, fixtureDir, candidateSha: "ccc" });
    const tree = git(["merge-tree", "--write-tree", "origin/main", sha], { cwd: clone }).split("\n")[0];
    const files = git(["ls-tree", "-r", "--name-only", tree, "--", "static"], { cwd: clone }).split("\n").sort();
    assert.deepEqual(files, ["static/assets/blob.bin", "static/favicon.ico", "static/index.html"]);
  } finally {
    await rm(clone, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
  }
});

test("assertMergeTreeMatchesFixture names extra paths", async () => {
  const { assertMergeTreeMatchesFixture } = await import("./promote-raw-canary.mjs");
  const dir = await mkdtemp(join(tmpdir(), "mt-"));
  try {
    git(["init", "-q", "-b", "main", dir]);
    git(["config", "user.email", "t@example.com"], { cwd: dir });
    git(["config", "user.name", "t"], { cwd: dir });
    await writeFile(join(dir, "x"), "x");
    git(["add", "-A"], { cwd: dir });
    git(["commit", "-q", "-m", "a"], { cwd: dir });
    git(["checkout", "-q", "-b", "b"], { cwd: dir });
    await mkdir(join(dir, "static"));
    await writeFile(join(dir, "static/.gitkeep"), "");
    git(["add", "-A"], { cwd: dir });
    git(["commit", "-q", "-m", "b"], { cwd: dir });
    assert.throws(() => assertMergeTreeMatchesFixture({ dir, fixtureDir, branch: "b", mainRef: "main" }), /extra paths \[static\/\.gitkeep\].*missing paths/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const body = Buffer.from("hello");
const manifest = {
  items: [{ path: "a/b c.ico", mime: "image/vnd.microsoft.icon", bytes: 5, sha256: createHash("sha256").update(body).digest("hex") }],
};
const res = (type, buf = body, status = 200) => ({
  ok: status < 400,
  status,
  headers: { get: () => type },
  arrayBuffer: async () => buf,
});
const opts = { host: "h.example", manifest, attempts: 2, intervalMs: 0, sleepImpl: async () => {} };

test("verifyRawPreview passes on matching bytes and content-type, fetching the encoded path", async () => {
  const urls = [];
  const n = await verifyRawPreview({ ...opts, fetchImpl: async (u) => (urls.push(u), res("image/vnd.microsoft.icon")) });
  assert.equal(n, 1);
  assert.deepEqual(urls, ["https://h.example/a/b%20c.ico"]);
});

test("verifyRawPreview fails on content-type, bytes or HTTP mismatch", async () => {
  await assert.rejects(verifyRawPreview({ ...opts, fetchImpl: async () => res("image/x-icon") }), /content-type image\/x-icon/);
  await assert.rejects(verifyRawPreview({ ...opts, fetchImpl: async () => res("image/vnd.microsoft.icon", Buffer.from("x")) }), /sha256/);
  await assert.rejects(verifyRawPreview({ ...opts, fetchImpl: async () => res("x", body, 404) }), /HTTP 404/);
});

test("previewHost builds the host and refuses a missing segment", () => {
  assert.equal(previewHost({ template: "staging-pr-{pr}-{segment}.sitebrew.site", pr: "7", segment: "abc" }), "staging-pr-7-abc.sitebrew.site");
  assert.throws(() => previewHost({ template: "t", pr: "7", segment: "" }), /RAW_CANARY_SEGMENT/);
  assert.throws(() => previewHost({ template: "t", pr: "x", segment: "a" }), /PR number/);
});

test("raw preview gate checks an unfollowed 301 location and the document CSP from fixtures", async () => {
  const { readFile } = await import("node:fs/promises");
  const pathRules = JSON.parse(await readFile(join(fixtureDir, ".sitebrew/replica-path-rules.json")));
  const staticImport = JSON.parse(await readFile(join(fixtureDir, ".sitebrew/static-import.json")));
  const html = Buffer.from("html");
  const manifest = { items: [{ path: "index.html", mime: "text/html", bytes: html.length, sha256: createHash("sha256").update(html).digest("hex") }] };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.redirect]);
    return url.endsWith(pathRules.rules[0].from)
      ? new Response(null, { status: 301, headers: { location: pathRules.rules[0].to } })
      : new Response(html, { headers: { "content-type": "text/html", "content-security-policy": staticImport.csp["/index.html"] } });
  };
  const input = { ...opts, manifest, pathRules, staticImport, fetchImpl, rulesMode: "enforce", log: () => {} };
  assert.equal(await verifyRawPreview(input), 1);
  assert.deepEqual(calls.slice(0, 3), [["https://h.example/index.html", "manual"], ["https://h.example/redirect-canary", "manual"], ["https://h.example/index.html", "manual"]]);
  for (const [label, mutate, pattern] of [
    ["missing CSP", (r) => { r.headers.delete("content-security-policy"); }, /content-security-policy/],
    ["wrong CSP", (r) => { r.headers.set("content-security-policy", "script-src 'none'"); }, /content-security-policy/],
    ["wrong location", (r) => { r.headers.set("location", "/wrong"); }, /expected 301 \+ location/],
  ]) {
    await assert.rejects(verifyRawPreview({ ...input, fetchImpl: async (url, init) => {
      const response = await fetchImpl(url, init);
      if ((label.includes("CSP") && url.endsWith("index.html")) || (label.includes("location") && url.endsWith("redirect-canary"))) mutate(response);
      return response;
    } }), pattern, label);
  }
  await assert.rejects(verifyRawPreview({ ...input, fetchImpl: async (url, init) => url.endsWith("redirect-canary")
    ? new Response(null, { status: 302, headers: { location: "/index.html" } }) : fetchImpl(url, init) }), /expected 301/);
});

test("raw preview groups: bytes/content-type always block; redirect/CSP block only with enforce, else warn", async () => {
  const { readFile } = await import("node:fs/promises");
  const pathRules = JSON.parse(await readFile(join(fixtureDir, ".sitebrew/replica-path-rules.json")));
  const staticImport = JSON.parse(await readFile(join(fixtureDir, ".sitebrew/static-import.json")));
  const html = Buffer.from("html");
  const manifest = { items: [{ path: "index.html", mime: "text/html", bytes: html.length, sha256: createHash("sha256").update(html).digest("hex") }] };
  const mk = ({ body = html, csp = staticImport.csp["/index.html"], status = 301 } = {}) => async (url) =>
    url.endsWith(pathRules.rules[0].from)
      ? new Response(null, { status, headers: status === 301 ? { location: pathRules.rules[0].to } : {} })
      : new Response(body, { headers: { "content-type": "text/html", ...(csp ? { "content-security-policy": csp } : {}) } });
  const run = (fetchImpl, rulesMode) => {
    const lines = [];
    return verifyRawPreview({ ...opts, manifest, pathRules, staticImport, fetchImpl, rulesMode, log: (l) => lines.push(l) }).then((n) => ({ n, lines }));
  };
  for (const mode of ["enforce", "report", undefined]) {
    await assert.rejects(run(mk({ body: Buffer.from("bad") }), mode), /sha256/, `group a fails in ${mode}`);
  }
  await assert.rejects(run(mk({ csp: null, status: 404 }), "enforce"), /content-security-policy[\s\S]*|expected 301/);
  for (const mode of ["report", undefined, "yes"]) {
    const { n, lines } = await run(mk({ csp: null, status: 404 }), mode);
    assert.equal(n, 1);
    assert.match(lines.join("\n"), /report-only/);
    assert.equal(lines.filter((l) => l.startsWith("::warning")).length, 2);
    assert.match(lines.join("\n"), /expected 301/);
    assert.match(lines.join("\n"), /content-security-policy/);
  }
  for (const mode of ["enforce", "report"]) {
    const { lines } = await run(mk(), mode);
    assert.equal(lines.some((l) => l.includes("::warning")), false);
  }
});
