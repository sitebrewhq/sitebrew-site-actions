import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { createHash } from "node:crypto";
import { uploadDirectoryToR2 } from "./upload-to-r2.mjs";

const workflow = parse(readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8"));
const stage = (job) => workflow.jobs[job].steps.find((s) => s.name === "Stage raw static tree").run;
const artifacts = {
  "replica-path-rules.json": { body: '{ "version": 1, "rules": [] }\n', limit: 64 * 1024 + '{"version":1,"rules":}\n'.length },
  "static-import.json": { body: '{ "csp": {} }\n', limit: 1024 * 1024 },
};
function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "raw-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".sitebrew"));
  mkdirSync(join(dir, "static"));
  writeFileSync(join(dir, "static/index.html"), "html");
  return dir;
}
function runStage(job, dir) {
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", stage(job)], { cwd: dir, encoding: "utf8" });
}

test("build and cleanup raw staging scripts remain identical", () => {
  assert.equal(stage("build"), stage("cleanup-build"));
});

for (const job of ["build", "cleanup-build"]) {
  test(`${job}: copies only approved metadata byte-for-byte; absent optional files are fine`, (t) => {
    const dir = repo(t);
    let r = runStage(job, dir);
    assert.equal(r.status, 0, r.stderr);
    for (const [name, { body }] of Object.entries(artifacts)) writeFileSync(join(dir, ".sitebrew", name), body);
    writeFileSync(join(dir, ".sitebrew/source-manifest.json"), "{}");
    writeFileSync(join(dir, ".sitebrew/unrelated.json"), "not JSON, ignored");
    writeFileSync(join(dir, ".sitebrew/build.json"), "untrusted marker");
    r = runStage(job, dir);
    assert.equal(r.status, 0, r.stderr);
    for (const [name, { body }] of Object.entries(artifacts)) assert.deepEqual(readFileSync(join(dir, "public/.sitebrew", name)), Buffer.from(body));
    assert.equal(existsSync(join(dir, "public/.sitebrew/unrelated.json")), false);
    assert.equal(existsSync(join(dir, "public/.sitebrew/build.json")), false);
  });
  for (const [name, { body, limit }] of Object.entries(artifacts)) {
    for (const kind of ["symlink", "dangling symlink", "directory", "oversize", "invalid JSON", "array", "null"]) {
      test(`${job}: rejects ${name}: ${kind}`, (t) => {
        const dir = repo(t), path = join(dir, ".sitebrew", name);
        if (kind === "symlink" || kind === "dangling symlink") {
          if (kind === "symlink") writeFileSync(join(dir, "target"), body);
          symlinkSync(join(dir, "target"), path);
        } else if (kind === "directory") mkdirSync(path);
        else writeFileSync(path, kind === "oversize" ? body.trimEnd().padEnd(limit + 1) : kind === "invalid JSON" ? "{" : kind === "array" ? "[]" : "null");
        const r = runStage(job, dir);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, new RegExp(name.replaceAll(".", "\\.")));
        assert.match(r.stderr, /regular file|exceeds|valid JSON|top-level shape/);
      });
    }
    test(`${job}: accepts ${name} exactly at byte limit`, (t) => {
      const dir = repo(t);
      const bytes = Buffer.from(body.trimEnd().padEnd(limit));
      writeFileSync(join(dir, ".sitebrew", name), bytes);
      const r = runStage(job, dir);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readFileSync(join(dir, "public/.sitebrew", name)), bytes);
    });
  }
  test(`${job}: limits shape to object/version/rules and leaves nativeImport open`, (t) => {
    const dir = repo(t), path = join(dir, ".sitebrew/replica-path-rules.json");
    for (const value of [{}, { version: 2, rules: [] }, { version: 1, rules: {} }]) {
      writeFileSync(path, JSON.stringify(value));
      assert.notEqual(runStage(job, dir).status, 0);
    }
    for (const extra of [{}, { nativeImport: true }, { nativeImport: false }, { nativeImport: "open", future: true }]) {
      writeFileSync(path, JSON.stringify({ version: 1, rules: [], ...extra }));
      const r = runStage(job, dir);
      assert.equal(r.status, 0, r.stderr);
    }
    // Static-import deliberately accepts any JSON object, including {}.
    writeFileSync(join(dir, ".sitebrew/static-import.json"), "{}");
    assert.equal(runStage(job, dir).status, 0);
  });
  test(`${job}: rejects symlinked metadata parent`, (t) => {
    const dir = repo(t);
    rmSync(join(dir, ".sitebrew"), { recursive: true });
    mkdirSync(join(dir, "metadata"));
    symlinkSync(join(dir, "metadata"), join(dir, ".sitebrew"));
    assert.notEqual(runStage(job, dir).status, 0);
  });
}

test("raw artifact upload accepts metadata outside inventory while still rejecting unlisted static files", async (t) => {
  const dir = repo(t), html = Buffer.from("html");
  const manifest = { items: [{ path: "index.html", mime: "text/html", bytes: html.length, sha256: createHash("sha256").update(html).digest("hex") }] };
  writeFileSync(join(dir, ".sitebrew/source-manifest.json"), JSON.stringify(manifest));
  for (const [name, { body }] of Object.entries(artifacts)) writeFileSync(join(dir, ".sitebrew", name), body);
  assert.equal(runStage("build", dir).status, 0);
  writeFileSync(join(dir, "public/.sitebrew/unrelated.json"), "ignored by uploader too");
  const uploaded = new Map();
  const upload = () => uploadDirectoryToR2({
    directory: join(dir, "public"), rawStatic: true, accountId: "a", bucket: "b", prefix: "p/", accessKeyId: "k", secretAccessKey: "s", log() {},
    fetchImpl: async (url, init) => { uploaded.set(new URL(url).pathname.split("/p/")[1], init.body); return new Response(null, { status: 200 }); },
  });
  await upload();
  assert.deepEqual([...uploaded.keys()].sort(), [".sitebrew/replica-path-rules.json", ".sitebrew/static-import.json", "index.html"]);
  for (const [name, { body }] of Object.entries(artifacts)) assert.deepEqual(uploaded.get(`.sitebrew/${name}`), Buffer.from(body));
  uploaded.clear();
  writeFileSync(join(dir, "public/extra.txt"), "unlisted");
  await assert.rejects(upload(), /files not listed.*extra.txt/);
  assert.equal(uploaded.size, 0);
});

test("raw cleanup inventory includes both metadata files and generated marker with opt-in unset", (t) => {
  const dir = repo(t);
  for (const [name, { body }] of Object.entries(artifacts)) writeFileSync(join(dir, ".sitebrew", name), body);
  writeFileSync(join(dir, ".sitebrew/source-manifest.json"), "{}");
  assert.equal(runStage("cleanup-build", dir).status, 0);
  const emit = workflow.jobs["cleanup-build"].steps.find((s) => s.name === "Emit build file list");
  assert.equal(emit.env.RAW_STATIC, "${{ steps.mode.outputs.raw }}");
  const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", emit.run], {
    cwd: dir, env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output"), BUILD_MARKER_ENABLED: "false", RAW_STATIC: "true" }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, "cleanup-files.txt"), "utf8"), ".sitebrew/build.json\n.sitebrew/replica-path-rules.json\n.sitebrew/static-import.json\nindex.html\n");
});

test("Hugo cleanup still includes its source-manifest file", (t) => {
  const dir = repo(t);
  mkdirSync(join(dir, "public/.sitebrew"), { recursive: true });
  writeFileSync(join(dir, "public/.sitebrew/source-manifest.json"), "{}");
  const emit = workflow.jobs["cleanup-build"].steps.find((s) => s.name === "Emit build file list");
  const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", emit.run], {
    cwd: dir, env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output"), BUILD_MARKER_ENABLED: "false", RAW_STATIC: "false" }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, "cleanup-files.txt"), "utf8"), ".sitebrew/source-manifest.json\n");
});
