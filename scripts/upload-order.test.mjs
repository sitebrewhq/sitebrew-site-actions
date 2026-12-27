import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectedBuildMarker, uploadDirectoryToR2, writeBuildMarker } from "./upload-to-r2.mjs";

// A real conditional object store: snapshots have ETags and stale writes fail.
class S3 {
  objects = new Map();
  puts = [];
  serial = 0;
  before = async () => {};
  fetch = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    await this.before(path, init);
    const existing = this.objects.get(path);
    if (init.method === "GET" && parsed.searchParams.has("list-type")) {
      this.listed = (this.listed ?? 0) + 1;
      if (this.denyList) return new Response("denied", { status: 403 });
      const prefix = `${path}/${parsed.searchParams.get("prefix")}`;
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return new Response(`<ListBucketResult>${keys.map((k) => `<Key>${k.slice(path.length + 1).replace(/&/g, "&amp;")}</Key>`).join("")}</ListBucketResult>`);
    }
    if (init.method === "DELETE") {
      this.puts.push({ path, status: 204, method: "DELETE" });
      if (this.failDelete?.test(path)) return new Response("no", { status: 500 });
      this.objects.delete(path);
      return new Response(null, { status: 204 });
    }
    if (init.method === "GET") {
      this.gets = (this.gets ?? []).concat(init.headers);
      return existing
        ? new Response(existing.body, { headers: { etag: this.weak ? `W/${existing.etag}` : existing.etag } })
        : new Response(null, { status: 404 });
    }
    if ((init.headers["if-none-match"] === "*" && existing) ||
        (init.headers["if-match"] && init.headers["if-match"] !== existing?.etag)) { // strong comparison, as R2 does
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
  assert.equal((await old.upload(s3)).uploaded, 0);
  assert.equal(s3.marker().runId, "11");
  assert.match(old.logs.join("\n"), /deploy skipped/);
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

test("weak ETag on read is sent strong; marker GET asks for identity encoding", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  await (await fixture(t, "9")).upload(s3);
  s3.weak = true;
  await run.upload(s3);
  assert.equal(s3.marker().runId, "10");
  assert.ok(s3.gets.length > 0 && s3.gets.every((h) => h["accept-encoding"] === "identity"));
  assert.match(s3.gets[0].authorization, /SignedHeaders=[^ ]*accept-encoding/);
});

test("unchanged-ETag double 412 fails distinctly after two attempts", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  await (await fixture(t, "9")).upload(s3);
  let markerPuts = 0;
  const base = s3.fetch;
  s3.fetch = async (url, init) => {
    if (init.method === "PUT" && url.endsWith("/build.json")) { markerPuts++; return new Response(null, { status: 412 }); }
    return base(url, init);
  };
  await assert.rejects(run.upload(s3), /precondition rejected for an unchanged object/);
  assert.equal(markerPuts, 2);
  assert.match(run.logs.join("\n"), /condition sent: if-match, ETag received: "\d+", ETag sent: "\d+"/);
});

test("changed-ETag 412 is retried", async (t) => {
  const s3 = new S3(), run = await fixture(t, "10");
  await (await fixture(t, "8")).upload(s3);
  let bumped = 0;
  const base = s3.fetch;
  s3.fetch = async (url, init) => {
    if (init.method === "PUT" && url.endsWith("/build.json") && bumped++ < 2) {
      s3.objects.get("/b/p/.sitebrew/build.json").etag = `"bump${bumped}"`;
    }
    return base(url, init);
  };
  await run.upload(s3);
  assert.equal(s3.marker().runId, "10");
  assert.equal(bumped, 3);
});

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
        if (url.includes("list-type")) return new Response("<ListBucketResult/>");
        if (init.method === "GET") {
          if (++reads <= 3) return new Response(null, { status: 404 });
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

// --- Stale object purge ---
async function site(t, files, runId = "10", { raw = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "purge-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = expectedBuildMarker({ sourceCommit: "a".repeat(40), runId, runAttempt: "1" });
  await writeBuildMarker(dir, marker);
  for (const [name, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), body);
  }
  const pathRules = { handoff: Buffer.from(JSON.stringify({ sourceCommit: "a".repeat(40), sha256: null })), expectedCommit: "a".repeat(40) };
  return (s3) => uploadDirectoryToR2({
    directory: dir, expectedMarker: marker, accountId: "a", bucket: "b", prefix: "p/", rawStatic: raw, pathRules,
    accessKeyId: "k", secretAccessKey: "s", fetchImpl: s3.fetch, log: () => {},
  });
}
const keys = (s3) => [...s3.objects.keys()].sort();

for (const raw of [false, true]) {
  test(`deploy removes files the next build no longer has (${raw ? "raw" : "hugo"}), in PUT, DELETE, rules, marker order`, async (t) => {
    const s3 = new S3();
    s3.objects.set("/b/other/keep.txt", { body: Buffer.from("x"), etag: '"o"' });
    s3.objects.set("/b/p/.sitebrew/custom.json", { body: Buffer.from("x"), etag: '"c"' });
    await (await site(t, { "a.txt": "a", "b.txt": "b", "_redirects": "/x /y" }, "10", { raw }))(s3);
    await (await site(t, { "a.txt": "a", "c.txt": "c" }, "11", { raw }))(s3);
    assert.deepEqual(keys(s3).filter((k) => !k.includes(".sitebrew/")), ["/b/other/keep.txt", "/b/p/a.txt", "/b/p/c.txt"]);
    assert.ok(s3.objects.has("/b/p/.sitebrew/custom.json"), "never deletes unreplaced .sitebrew keys");
    assert.ok(s3.objects.has("/b/p/.sitebrew/replica-path-rules.json"));
    assert.equal(s3.marker().runId, "11");
    const order = s3.puts.map((p) => p.method === "DELETE" ? "D" : p.path.endsWith("build.json") ? "M" : p.path.endsWith("rules.json") ? "R" : "P").join("");
    assert.match(order, /^P+RMP+D+RM$/);
    assert.deepEqual(s3.puts.filter((p) => p.method === "DELETE").map((p) => p.path).sort(), ["/b/p/_redirects", "/b/p/b.txt"]);
  });
}

test("failed PUT performs no deletion and keeps the previous marker", async (t) => {
  const s3 = new S3();
  await (await site(t, { "a.txt": "a", "b.txt": "b" }, "10"))(s3);
  const fetch = s3.fetch;
  s3.fetch = async (url, init) => url.endsWith("/c.txt") ? new Response("no", { status: 500 }) : fetch(url, init);
  await assert.rejects((await site(t, { "a.txt": "a", "c.txt": "c" }, "11"))(s3), /answered 500/);
  assert.ok(s3.objects.has("/b/p/b.txt"));
  assert.equal(s3.marker().runId, "10");
  assert.equal(s3.listed, 1, "only the first deploy listed");
});

test("failed DELETE fails the deployment before the marker is written", async (t) => {
  const s3 = new S3();
  await (await site(t, { "a.txt": "a", "b.txt": "b" }, "10"))(s3);
  s3.failDelete = /b\.txt$/;
  await assert.rejects((await site(t, { "a.txt": "a" }, "11"))(s3), /deleting stale p\/b\.txt answered 500/);
  assert.equal(s3.marker().runId, "10");
});

test("a credential that cannot list fails instead of skipping the purge", async (t) => {
  const s3 = new S3();
  s3.denyList = true;
  await assert.rejects((await site(t, { "a.txt": "a" }, "10"))(s3), /listing p\/ .*answered 403/);
  assert.equal(s3.objects.has("/b/p/.sitebrew/build.json"), false);
});

test("a run older than the stored marker deletes nothing", async (t) => {
  const s3 = new S3();
  await (await site(t, { "a.txt": "a", "new.txt": "n" }, "11"))(s3);
  await (await site(t, { "a.txt": "a" }, "10"))(s3);
  assert.ok(s3.objects.has("/b/p/new.txt"));
  assert.equal(s3.marker().runId, "11");
  assert.equal(s3.puts.some((p) => p.method === "DELETE"), false);
});

test("listing is scoped to the prefix, paginated and sees XML-escaped keys", async (t) => {
  const s3 = new S3();
  const fetch = s3.fetch;
  const seen = [];
  s3.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.searchParams.has("list-type")) {
      seen.push(u.searchParams.get("prefix"));
      if (!u.searchParams.has("continuation-token")) {
        return new Response("<R><Key>p/a&amp;b.txt</Key><IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken></R>");
      }
      assert.equal(u.searchParams.get("continuation-token"), "t1");
      return new Response("<R><Key>p/z.txt</Key><IsTruncated>false</IsTruncated></R>");
    }
    return fetch(url, init);
  };
  await (await site(t, { "a.txt": "a" }, "10"))(s3);
  assert.deepEqual(seen, ["p/", "p/"]);
  assert.deepEqual(s3.puts.filter((p) => p.method === "DELETE").map((p) => p.path).sort(), ["/b/p/a%26b.txt", "/b/p/z.txt"]);
});

test("older run uploading after a newer run does not change live content", async (t) => {
  const s3 = new S3(), old = await fixture(t, "10"), recent = await fixture(t, "11");
  await recent.upload(s3);
  const before = new Map([...s3.objects].map(([k, v]) => [k, v.body.toString()]));
  s3.puts.length = 0;
  await old.upload(s3);
  assert.deepEqual(s3.puts, []);
  assert.deepEqual(new Map([...s3.objects].map(([k, v]) => [k, v.body.toString()])), before);
  assert.equal(s3.objects.get("/b/p/0.txt").body.toString(), "11");
});
