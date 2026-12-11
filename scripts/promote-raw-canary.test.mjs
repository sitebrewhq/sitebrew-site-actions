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

    const sha1 = pushRawCanary({ dir: clone, fixtureDir, candidateSha: "aaa" });
    assert.equal(git(["rev-parse", "canary/promote-raw"], { cwd: bare }), sha1);
    const files = git(["ls-tree", "-r", "--name-only", sha1], { cwd: bare }).split("\n").sort();
    assert.deepEqual(files, [
      ".github/workflows/build.yml",
      ".sitebrew/raw-static.json",
      ".sitebrew/source-manifest.json",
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
