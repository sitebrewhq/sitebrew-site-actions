// Promotion gate for raw static mode (issue #25). Runs the REAL `build.yml`
// "Detect raw static mode" and "Stage raw static tree" steps and the real
// uploader against fixtures/raw-canary, then checks what would be served:
// bytes and Content-Type per file equal the manifest, HTML is unminified and
// the internal manifest is not published.
//
// Hermetic pre-check only. The real build+deploy+HTTP check is the standing
// `canary/promote-raw` PR (promote-raw-canary.mjs + verify-raw-preview.mjs).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { expectedBuildMarker, uploadDirectoryToR2, writeBuildMarker } from "./upload-to-r2.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
const buildJob = workflow.slice(workflow.indexOf("\n  build:\n") + 1).split(/\n(?=  [\w-]+:\n)/)[0];
function stepScript(name) {
  const block = buildJob.split(/(?=^      - name: )/m).find((b) => b.startsWith(`      - name: ${name}\n`));
  return block.match(/^        run: \|\n((?:          [^\n]*\n|\n)+)/m)[1].replace(/^          /gm, "");
}

export async function runRawCanary() {
  const dir = mkdtempSync(join(tmpdir(), "raw-canary-"));
  try {
    cpSync(join(root, "fixtures/raw-canary"), dir, { recursive: true });
    const out = join(dir, "gh-output");
    writeFileSync(out, "");
    for (const name of ["Detect raw static mode", "Stage raw static tree"]) {
      const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", stepScript(name)], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out }, encoding: "utf8" });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    }
    assert.match(readFileSync(out, "utf8"), /^raw=true$/m);

    // The rules artifact travels as a git blob of the checkout commit.
    const git = (...args) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git("init", "-q"); git("add", "-A", "-f"); git("commit", "-q", "-m", "fixture");
    const sourceCommit = git("rev-parse", "HEAD");
    const install = spawnSync("bash", ["-e", "-o", "pipefail", "-c", stepScript("Install path rules artifact")], {
      cwd: dir, env: { ...process.env, SOURCE_COMMIT: sourceCommit, SITE_DIR: "public", PATH_RULES_HANDOFF: ".path-rules-handoff.json" }, encoding: "utf8" });
    assert.equal(install.status, 0, `install path rules: ${install.stderr}`);

    const marker = expectedBuildMarker({ sourceCommit, runId: "1", runAttempt: "1" });
    await writeBuildMarker(join(dir, "public"), marker);
    const served = new Map();
    await uploadDirectoryToR2({
      directory: join(dir, "public"), accountId: "a", bucket: "b", prefix: "p/", accessKeyId: "k", secretAccessKey: "s", sessionToken: "t",
      rawStatic: true, expectedMarker: marker, log() {},
      pathRules: { handoff: readFileSync(join(dir, ".path-rules-handoff.json")), expectedCommit: sourceCommit },
      fetchImpl: async (url, init) => { if (url.includes("list-type")) return { ok: true, text: async () => "" }; if (init.method === "GET") return { status: 404 }; served.set(decodeURIComponent(new URL(url).pathname.split("/").slice(3).join("/")), { body: init.body, type: init.headers["content-type"] }); return { ok: true }; },
    });
    const { items } = JSON.parse(readFileSync(join(dir, ".sitebrew/source-manifest.json"), "utf8"));
    const artifacts = ["replica-path-rules.json", "static-import.json"];
    assert.deepEqual([...served.keys()].sort(), [...items.map((i) => i.path), ...artifacts.map((name) => `.sitebrew/${name}`), ".sitebrew/build.json"].sort(), "served set includes only inventory, allowed artifacts and completion marker");
    for (const name of artifacts) {
      assert.deepEqual(served.get(`.sitebrew/${name}`).body, readFileSync(join(dir, ".sitebrew", name)));
    }
    assert.deepEqual(served.get(".sitebrew/build.json").body, marker);
    for (const item of items) {
      const got = served.get(item.path);
      assert.equal(got.type, item.mime, `${item.path}: content-type`);
      assert.ok(Buffer.from(got.body).equals(readFileSync(join(dir, "static", item.path))), `${item.path}: bytes`);
    }
    assert.match(Buffer.from(served.get("index.html").body).toString(), /<p>  not   minified  <\/p>/);
    return items.length;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`raw canary ok: ${await runRawCanary()} file(s) verified against the manifest`);
}
