import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { uploadDirectoryToR2 } from "./upload-to-r2.mjs";
import { runRawCanary } from "./raw-canary-check.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const workflow = readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8");
const job = (name) => workflow.slice(workflow.indexOf(`\n  ${name}:\n`) + 1).split(/\n(?=  [\w-]+:\n)/)[0];
const step = (j, name) => j.split(/(?=^      - name: )/m).find((b) => b.startsWith(`      - name: ${name}\n`));
const script = (s) => s.match(/^        run: \|\n((?:          [^\n]*\n|\n)+)/m)[1].replace(/^          /gm, "");

describe("raw static workflow mode", () => {
  for (const jobName of ["build", "cleanup-build"]) {
    test(`${jobName}: hugo, npm and build steps are skipped in raw mode`, () => {
      const j = job(jobName);
      for (const name of ["Install Hugo", "Install npm dependencies (if the site opts in)", "Build"]) {
        assert.match(step(j, name), /steps\.mode\.outputs\.raw != 'true'/, name);
      }
      assert.match(step(j, "Stage raw static tree"), /if: steps\.mode\.outputs\.raw == 'true'/);
    });
  }
  test("deploy passes the build job's raw flag to the uploader", () => {
    assert.match(step(job("deploy"), "Upload site to R2"), /RAW_STATIC: \$\{\{ needs\.build\.outputs\.raw \}\}/);
  });

  function withRepo(fn, { marker = true } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "raw-mode-"));
    try {
      mkdirSync(join(dir, ".sitebrew"));
      mkdirSync(join(dir, "static"));
      if (marker) writeFileSync(join(dir, ".sitebrew", "raw-static.json"), '{"version":1,"mode":"raw-static"}');
      return fn(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const sh = (text, cwd, out) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", text], { cwd, env: { ...process.env, GITHUB_OUTPUT: out }, encoding: "utf8" });

  test("marker selects raw mode; absence keeps Hugo mode", () => {
    for (const marker of [true, false]) {
      withRepo((dir) => {
        const out = join(dir, "out");
        const r = sh(script(step(job("build"), "Detect raw static mode")), dir, out);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(readFileSync(out, "utf8").trim(), `raw=${marker}`);
      }, { marker });
    }
  });

  test("invalid markers fail the job instead of falling back to Hugo", () => {
    const bad = ["{}", "not json", "[]", "null", '{"version":2,"mode":"raw-static"}', '{"version":1,"mode":"other"}', '{"version":"1","mode":"raw-static"}', '{"version":1,"mode":"raw-static","x":1}'];
    for (const jobName of ["build", "cleanup-build"]) for (const content of bad) {
      withRepo((dir) => {
        writeFileSync(join(dir, ".sitebrew", "raw-static.json"), content);
        const out = join(dir, "out");
        const r = sh(script(step(job(jobName), "Detect raw static mode")), dir, out);
        assert.notEqual(r.status, 0, `${jobName}: ${content}`);
        assert.ok(!existsSync(out) || !/raw=/.test(readFileSync(out, "utf8")));
      });
    }
  });
  test("symlinked marker or .sitebrew fails", () => {
    withRepo((dir) => {
      writeFileSync(join(dir, "real.json"), '{"version":1,"mode":"raw-static"}');
      rmSync(join(dir, ".sitebrew", "raw-static.json"));
      symlinkSync(join(dir, "real.json"), join(dir, ".sitebrew", "raw-static.json"));
      assert.notEqual(sh(script(step(job("build"), "Detect raw static mode")), dir, join(dir, "out")).status, 0);
    });
    withRepo((dir) => {
      mkdirSync(join(dir, "elsewhere"));
      writeFileSync(join(dir, "elsewhere", "raw-static.json"), '{"version":1,"mode":"raw-static"}');
      rmSync(join(dir, ".sitebrew"), { recursive: true });
      symlinkSync(join(dir, "elsewhere"), join(dir, ".sitebrew"));
      assert.notEqual(sh(script(step(job("build"), "Detect raw static mode")), dir, join(dir, "out")).status, 0);
    });
  });
  test("staging rejects static/.sitebrew", () => {
    withRepo((dir) => {
      mkdirSync(join(dir, "static", ".sitebrew"));
      assert.notEqual(sh(script(step(job("build"), "Stage raw static tree")), dir, join(dir, "o")).status, 0);
    });
  });
  test("promote gates stable on the raw canary", () => {
    const promote = readFileSync(new URL("../.github/workflows/promote.yml", import.meta.url), "utf8");
    assert.match(promote, /raw-gate:[\s\S]*node scripts\/raw-canary-check\.mjs/);
    assert.match(promote, /\n  promote:\n    needs: raw-gate\n/);
  });
  test("promote gates stable on the real raw canary PR preview", () => {
    const promote = readFileSync(new URL("../.github/workflows/promote.yml", import.meta.url), "utf8");
    assert.match(promote, /promote-raw-canary\.mjs/);
    assert.match(promote, /id: wait_raw[\s\S]*CANDIDATE_SHA: \$\{\{ steps\.raw_candidate\.outputs\.sha \}\}/);
    assert.match(promote, /id: verify_raw[\s\S]*verify-raw-preview\.mjs/);
    assert.match(promote, /name: Promote stable\n\s+if: [^\n]*wait_raw[^\n]*verify_raw\.outcome == 'success'/);
    assert.doesNotMatch(promote, /\.github\/workflows[^\n]*git (add|push)/);
  });
  test("synthetic raw site: served bytes and content-type equal the manifest", async () => {
    assert.equal(await runRawCanary(), 3);
  });

  test("staging copies static/ byte-for-byte and adds the manifest", () => {
    withRepo((dir) => {
      const bytes = Buffer.from([0, 1, 2, 255, 10]);
      mkdirSync(join(dir, "static", "a"));
      writeFileSync(join(dir, "static", "a", "x.bin"), bytes);
      writeFileSync(join(dir, "static", "index.html"), "<p>  not   minified </p>\n");
      writeFileSync(join(dir, ".sitebrew", "source-manifest.json"), "{}");
      const r = sh(script(step(job("build"), "Stage raw static tree")), dir, join(dir, "o"));
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readFileSync(join(dir, "public", "a", "x.bin")), bytes);
      assert.equal(readFileSync(join(dir, "public", "index.html"), "utf8"), "<p>  not   minified </p>\n");
      assert.ok(existsSync(join(dir, "public", ".sitebrew", "source-manifest.json")));
    });
  });

  test("staging rejects symlinks and a missing static/", () => {
    withRepo((dir) => {
      symlinkSync("/etc/passwd", join(dir, "static", "link"));
      assert.notEqual(sh(script(step(job("build"), "Stage raw static tree")), dir, join(dir, "o")).status, 0);
    });
    withRepo((dir) => {
      rmSync(join(dir, "static"), { recursive: true });
      assert.notEqual(sh(script(step(job("cleanup-build"), "Stage raw static tree")), dir, join(dir, "o")).status, 0);
    });
  });

  test("cleanup list in raw mode comes from the raw tree", () => {
    withRepo((dir) => {
      writeFileSync(join(dir, "static", "index.html"), "x");
      writeFileSync(join(dir, ".sitebrew", "source-manifest.json"), "{}");
      const j = job("cleanup-build");
      const temp = join(dir, "tmp"); mkdirSync(temp);
      let r = sh(script(step(j, "Stage raw static tree")), dir, join(dir, "o"));
      assert.equal(r.status, 0, r.stderr);
      r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script(step(j, "Emit build file list"))], {
        cwd: dir, env: { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: join(dir, "o2"), RAW_STATIC: "true", BUILD_MARKER_ENABLED: "false" }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(temp, "cleanup-files.txt"), "utf8"), ".sitebrew/build.json\n.sitebrew/replica-path-rules.json\nindex.html\n");
    });
  });
});

describe("uploader manifest", () => {
  const ico = Buffer.from([0, 0, 1, 0]);
  const html = Buffer.from("<p>hi</p>");
  async function run({ items, rawStatic = true, files = {}, manifest = true }) {
    const dir = mkdtempSync(join(tmpdir(), "raw-up-"));
    try {
      mkdirSync(join(dir, ".sitebrew"));
      writeFileSync(join(dir, "favicon.ico"), ico);
      writeFileSync(join(dir, "index.html"), html);
      for (const [k, v] of Object.entries(files)) { mkdirSync(dirname(join(dir, k)), { recursive: true }); writeFileSync(join(dir, k), v); }
      if (manifest) writeFileSync(join(dir, ".sitebrew", "source-manifest.json"), JSON.stringify({ items }));
      const types = {}; let puts = 0;
      await uploadDirectoryToR2({
        directory: dir, accountId: "a", bucket: "b", prefix: "p/", accessKeyId: "k", secretAccessKey: "s", sessionToken: "t",
        rawStatic, log() {},
        fetchImpl: async (url, init) => { if (url.includes("list-type")) return { ok: true, text: async () => "" }; puts++; types[decodeURIComponent(new URL(url).pathname.split("/").slice(3).join("/"))] = init.headers["content-type"]; return { ok: true }; },
      }).catch((e) => { e.puts = puts; throw e; });
      return types;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const good = () => [
    { path: "favicon.ico", mime: "image/vnd.microsoft.icon", bytes: ico.length, sha256: sha(ico) },
    { path: "index.html", mime: "text/html", bytes: html.length, sha256: sha(html) },
  ];

  test("manifest mime wins", async () => {
    const t = await run({ items: good() });
    assert.equal(t["favicon.ico"], "image/vnd.microsoft.icon");
    assert.equal(t["index.html"], "text/html");
  });
  test("without a manifest the extension mapping applies", async () => {
    const t = await run({ manifest: false, files: { "other.xyz": "z" } });
    assert.equal(t["other.xyz"], "application/octet-stream");
    assert.equal(t["favicon.ico"], "image/x-icon");
  });
  test("raw mode does not publish the internal manifest", async () => {
    const t = await run({ items: good() });
    assert.ok(!(".sitebrew/source-manifest.json" in t));
  });
  test("unlisted file uploads with the extension type", async () => {
    const t = await run({ items: good().slice(0, 1) });
    assert.equal(t["index.html"], "text/html; charset=utf-8");
    assert.equal(t["favicon.ico"], "image/vnd.microsoft.icon");
    const u = await run({ items: good().slice(1), files: { "extra.css": "a" } });
    assert.equal(u["extra.css"], "text/css; charset=utf-8");
  });
  test("manifest entry for a missing file is ignored", async () => {
    const items = good(); items.push({ path: "gone.txt", mime: "text/plain", bytes: 0, sha256: sha("") });
    const t = await run({ items });
    assert.ok(!("gone.txt" in t));
  });
  test("bytes/sha256 mismatch still uploads with manifest mime", async () => {
    const items = good(); items[0].bytes += 1; items[1].sha256 = "0".repeat(64);
    const t = await run({ items });
    assert.equal(t["favicon.ico"], "image/vnd.microsoft.icon");
    assert.equal(t["index.html"], "text/html");
  });
  test("items with only path + mime are accepted", async () => {
    const t = await run({ items: [{ path: "favicon.ico", mime: "image/png" }] });
    assert.equal(t["favicon.ico"], "image/png");
  });
  test("manifest is ignored outside raw mode", async () => {
    const t = await run({ items: good(), rawStatic: false });
    assert.equal(t["favicon.ico"], "image/x-icon");
  });
  describe("per-path mime overrides", () => {
    const ov = (p, v) => ({ [`.sitebrew/mime/${p}`]: v });
    test("override only", async () => {
      const t = await run({ manifest: false, files: { ...ov("favicon.ico", "image/png\n"), ...ov("a/b.bin", "x/y") , "a/b.bin": "z" } });
      assert.equal(t["favicon.ico"], "image/png");
      assert.equal(t["a/b.bin"], "x/y");
    });
    test("override beats legacy manifest; manifest still applies elsewhere", async () => {
      const t = await run({ items: good(), files: ov("favicon.ico", "image/png") });
      assert.equal(t["favicon.ico"], "image/png");
      assert.equal(t["index.html"], "text/html");
    });
    test("override files are never uploaded", async () => {
      const t = await run({ items: good(), files: ov("favicon.ico", "image/png") });
      assert.ok(!Object.keys(t).some((k) => k.startsWith(".sitebrew/mime/")));
    });
    test("orphan override is ignored", async () => {
      const t = await run({ manifest: false, files: ov("nope.bin", "image/png") });
      assert.ok(!("nope.bin" in t));
      assert.equal(t["favicon.ico"], "image/x-icon");
    });
    for (const [name, value] of [["empty", ""], ["blank line", "\n"], ["embedded newline", "a/b\nc/d"], ["embedded CR", "a/b\rc"]]) {
      test(`invalid override (${name}) fails naming the path`, async () => {
        await assert.rejects(run({ manifest: false, files: ov("favicon.ico", value) }), (e) => /\.sitebrew\/mime\/favicon\.ico/.test(e.message) && e.puts === 0);
      });
    }
  });
  for (const [name, mutate] of [
    ["invalid bytes", (i) => { i[0].bytes = -1; }],
    ["invalid sha256", (i) => { i[1].sha256 = "zz"; }],
    ["bad path", (i) => { i[0].path = "../x"; }],
  ]) {
    test(`fails before any upload on ${name}`, async () => {
      const items = good(); mutate(items);
      await assert.rejects(run({ items }), (e) => e.puts === 0);
    });
  }
});
