import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedBuildMarker, uploadDirectoryToR2, writeBuildMarker } from "./upload-to-r2.mjs";

// A real conditional object store: snapshots have ETags and stale writes fail.
class S3 {
  objects = new Map();
  puts = [];
  serial = 0;
  before = async () => {};
  fetch = async (url, init) => {
    const path = new URL(url).pathname;
    await this.before(path, init);
    const existing = this.objects.get(path);
    if (init.method === "GET") {
      return existing
        ? new Response(existing.body, { headers: { etag: existing.etag } })
        : new Response(null, { status: 404 });
    }
    if ((init.headers["if-none-match"] === "*" && existing) ||
        (init.headers["if-match"] && init.headers["if-match"] !== existing?.etag)) {
      this.puts.push({ path, status: 412 });
      return new Response(null, { status: 412 });
    }
    if (path.endsWith("/build.json")) {
      assert.match(init.headers.authorization, /SignedHeaders=[^ ]*if-(?:none-)?match/);
    }
    this.objects.set(path, { body: Buffer.from(init.body), etag: `"${++this.serial}"` });
    this.puts.push({ path, status: 200 });
    return new Response(null, { status: 200 });
  };
  marker() { return JSON.parse(this.objects.get("/b/p/.sitebrew/build.json").body); }
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
async function fixture(t, runId, runAttempt = "1") {
  const dir = await mkdtemp(join(tmpdir(), "upload-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = expectedBuildMarker({ sourceCommit: "a".repeat(40), runId, runAttempt });
  await writeBuildMarker(dir, marker);
  for (let i = 0; i < 12; i++) await writeFile(join(dir, `${i}.txt`), runId);
  const logs = [];
  return { logs, upload: (s3) => uploadDirectoryToR2({
    directory: dir, expectedMarker: marker, accountId: "a", bucket: "b", prefix: "p/",
    accessKeyId: "k", secretAccessKey: "s", fetchImpl: s3.fetch, log: (line) => logs.push(line),
  }) };
}

test("completion marker is strictly last, after every in-flight file settles", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  const started = deferred(), release = deferred();
  s3.before = async (path) => {
    if (path.endsWith("/0.txt")) { started.resolve(); await release.promise; }
  };
  const upload = run.upload(s3);
  await started.promise;
  assert.equal(s3.objects.has("/b/p/.sitebrew/build.json"), false);
  release.resolve();
  assert.equal((await upload).uploaded, 13);
  assert.equal(s3.puts.at(-1).path, "/b/p/.sitebrew/build.json");
  assert.equal(s3.objects.size, 13);
});

test("failed upload waits for remaining workers and never publishes a marker", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  const started = deferred(), release = deferred();
  const fetch = s3.fetch;
  s3.fetch = async (url, init) => {
    if (url.endsWith("/0.txt")) { started.resolve(); await release.promise; }
    if (url.endsWith("/1.txt")) return new Response("failed", { status: 500 });
    return fetch(url, init);
  };
  let settled = false;
  const upload = run.upload(s3).finally(() => { settled = true; });
  const check = assert.rejects(upload, /answered 500/);
  await started.promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  release.resolve();
  await check;
  assert.equal(s3.objects.has("/b/p/.sitebrew/build.json"), false);
});

test("older run finishing after newer preserves completed marker", async (t) => {
  const s3 = new S3(), old = await fixture(t, "10"), recent = await fixture(t, "11");
  await recent.upload(s3);
  assert.equal((await old.upload(s3)).uploaded, 12);
  assert.equal(s3.marker().runId, "11");
  assert.match(old.logs.join("\n"), /newer completed run kept/);
});

for (const initial of [false, true]) {
  for (const winner of ["older", "newer"]) {
    test(`interleaved CAS: ${winner} writes first, marker initially ${initial ? "present" : "absent"}`, async (t) => {
      const s3 = new S3(), old = await fixture(t, "10"), recent = await fixture(t, "11");
      if (initial) await (await fixture(t, "9")).upload(s3);
      const blocked = deferred(), release = deferred();
      let held = false;
      s3.before = async (path, init) => {
        if (path.endsWith("/build.json") && init.method === "PUT" && !held) {
          held = true; blocked.resolve(); await release.promise;
        }
      };
      const loser = winner === "older" ? recent : old;
      const first = loser.upload(s3);
      await blocked.promise;
      await (winner === "older" ? old : recent).upload(s3);
      release.resolve();
      await first;
      assert.equal(s3.marker().runId, "11");
      assert.ok(s3.puts.some((p) => p.status === 412));
      assert.match(loser.logs.join("\n"), /CAS lost race \(412\)/);
      if (winner === "newer") assert.match(old.logs.join("\n"), /skipping marker \(success\)/);
    });
  }
}

test("rerun attempts are ordered numerically without overriding newer run IDs", async (t) => {
  const s3 = new S3();
  await (await fixture(t, "90071992547409930", "10")).upload(s3);
  await (await fixture(t, "90071992547409930", "2")).upload(s3);
  assert.equal(s3.marker().runAttempt, "10");
  await (await fixture(t, "90071992547409931", "1")).upload(s3);
  assert.equal(s3.marker().runId, "90071992547409931");
});

test("legacy marker migrates using its ETag; read errors do not become unconditional writes", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  s3.objects.set("/b/p/.sitebrew/build.json", { body: Buffer.from('{"sourceCommit":"legacy"}'), etag: '"legacy"' });
  await run.upload(s3);
  assert.equal(s3.marker().runId, "10");
  s3.fetch = async (url, init) => init.method === "GET"
    ? new Response(null, { status: 403 }) : new Response(null, { status: 200 });
  await assert.rejects(run.upload(s3), /reading build marker answered 403/);
});

test("real CLI exits nonzero on file failure and zero when its marker loses a 412 race", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "upload-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = join(dir, "public");
  await writeBuildMarker(site, Buffer.from("replaced"));
  await writeFile(join(site, "index.html"), "file");
  await writeFile(join(dir, "handoff.json"), JSON.stringify({ sourceCommit: "a".repeat(40), sha256: null }));
  for (const fail of [true, false]) {
    const transport = join(dir, "transport.mjs");
    await writeFile(transport, `
      import { appendFileSync } from "node:fs";
      let reads = 0;
      globalThis.fetch = async (url, init) => {
        if (init.method === "GET") {
          if (++reads === 1) return new Response(null, { status: 404 });
          return new Response(JSON.stringify({ runId: "11", runAttempt: "1" }), { headers: { etag: '"newer"' } });
        }
        if (url.endsWith("/build.json")) {
          appendFileSync(${JSON.stringify(join(dir, "marker-attempt"))}, "attempt");
          return new Response(null, { status: 412 });
        }
        return new Response(null, { status: ${fail ? 500 : 200} });
      };
    `);
    const result = spawnSync(process.execPath, ["--import", transport, new URL("./upload-to-r2.mjs", import.meta.url).pathname], {
      env: { ...process.env, R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_PREFIX: "p/", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s", R2_SESSION_TOKEN: "t",
        BUILD_MARKER_ENABLED: "true", GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "1", EXPECTED_SOURCE_COMMIT: "a".repeat(40), SITE_DIR: site, PATH_RULES_HANDOFF: join(dir, "handoff.json") },
      encoding: "utf8",
    });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    if (fail) {
      const { access } = await import("node:fs/promises");
      await assert.rejects(access(join(dir, "marker-attempt")));
    } else assert.match(result.stdout, /CAS lost race \(412\)[\s\S]*newer completed run kept/);
  }
});
