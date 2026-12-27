import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { expectedBuildMarker, uploadDirectoryToR2 } from "./upload-to-r2.mjs";
import { serializeRedirectRules, normalizeRedirectRules, sha256Hex } from "./path-rules.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const module_ = readFileSync(join(root, "scripts/path-rules.mjs"), "utf8");
const STEP = "Install path rules artifact";
const KEY = ".sitebrew/replica-path-rules.json";
const commitA = "a".repeat(40);

// In-memory object store recording every PUT in order.
class Store {
  objects = new Map(); puts = [];
  fetch = async (url, init) => {
    const key = decodeURIComponent(new URL(url).pathname).replace(/^\/b\//, "");
    if (url.includes("list-type")) return new Response("<ListBucketResult/>");
    if (init.method === "GET") return this.objects.has(key) ? new Response(this.objects.get(key), { headers: { etag: '"e"' } }) : new Response(null, { status: 404 });
    this.puts.push(key);
    if (this.failOn?.test(key)) return new Response("no", { status: 500 });
    this.objects.set(key, Buffer.from(init.body));
    return new Response(null, { status: 200 });
  };
}
const doc = (rules) => Buffer.from(`{"version":1,"rules":${serializeRedirectRules(normalizeRedirectRules(rules))}}\n`);
const emptyDoc = Buffer.from('{"version":1,"rules":[]}\n');

for (const name of ["build", "sitebrew"]) {
  const text = readFileSync(join(root, ".github/workflows", `${name}.yml`), "utf8");
  const workflow = parse(text);
  const steps = workflow.jobs.build.steps;
  const index = steps.findIndex((s) => s.name === STEP);

  test(`${name}: the copier step is credential-free, after the build, before the cache save, and is the validator source`, () => {
    assert.ok(index > 0);
    const names = steps.map((s) => s.name);
    assert.ok(index > names.indexOf(name === "build" ? "Build" : "Build in the recorded image"));
    if (name === "build") assert.ok(index > names.indexOf("Stage raw static tree"));
    assert.ok(index < steps.findIndex((s) => s.uses?.startsWith("actions/cache/save")));
    assert.equal(steps[index].uses, undefined);
    assert.equal(steps[index].if, undefined, "runs in every mode");
    assert.equal(workflow.jobs.build.permissions?.["id-token"], undefined);
    assert.equal(steps[index].env.SOURCE_COMMIT, "${{ github.sha }}");
    // One validator: the pasted copy is byte-identical to scripts/path-rules.mjs.
    const run = steps[index].run;
    assert.equal(run, `set -euo pipefail\nnode --input-type=module - <<'NODE'\n${module_}installRulesCli(process.env);\nNODE\n`);
    assert.doesNotMatch(run, /\$\{\{/);
    const cache = steps.find((s) => s.uses?.startsWith("actions/cache/save"));
    assert.equal(cache.with.path, "public\n.path-rules-handoff.json\n");
  });

  test(`${name}: the credentialed job restores the handoff, runs no site code and adds no new action`, () => {
    const deploy = workflow.jobs.deploy;
    const restore = deploy.steps.find((s) => s.uses?.startsWith("actions/cache/restore"));
    assert.equal(restore.with.path, "public\n.path-rules-handoff.json\n");
    assert.equal(restore.with["fail-on-cache-miss"], true);
    const upload = deploy.steps.find((s) => s.name === "Upload site to R2");
    assert.equal(upload.env.PATH_RULES_HANDOFF, ".path-rules-handoff.json");
    assert.equal(upload.env.EXPECTED_SOURCE_COMMIT, "${{ github.sha }}");
    assert.equal(upload.run, "node .site-actions/scripts/upload-to-r2.mjs");
    for (const step of deploy.steps) assert.doesNotMatch(step.run ?? "", /^\s*(hugo|npm|npx|make|\.\/|node public|bash public)\b/m);
    const allowed = new Set(["actions/checkout", "actions/cache/save", "actions/cache/restore", "actions/upload-artifact", "actions/download-artifact",
      "actions/github-script", "peaceiris/actions-hugo"]);
    for (const job of Object.values(workflow.jobs)) for (const step of job.steps ?? []) if (step.uses) assert.ok(allowed.has(step.uses.split("@")[0]), step.uses);
  });

  test(`${name}: cleanup inventory always lists the rules key`, () => {
    const emit = workflow.jobs["cleanup-build"].steps.find((s) => s.name === "Emit build file list");
    const dir = mkdtempSync(join(tmpdir(), "inventory-"));
    try {
      mkdirSync(join(dir, "public"));
      writeFileSync(join(dir, "public/index.html"), "x");
      const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", emit.run], { cwd: dir, encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "out"), BUILD_MARKER_ENABLED: "false", RAW_STATIC: "false" } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(join(dir, "cleanup-files.txt"), "utf8"), `${KEY}\nindex.html\n`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // The real step script and the real uploader, with a shared in-memory store.
  test(`${name}: transfer → upload end to end`, async (t) => {
    const store = new Store();
    const work = mkdtempSync(join(tmpdir(), "path-rules-e2e-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    let n = 0;
    async function deploy({ committed, deployCommit, tamper, failContent, marker = false }) {
      const dir = join(work, `run${++n}`);
      mkdirSync(join(dir, "public/.sitebrew"), { recursive: true });
      const git = (...args) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
      git("init", "-q");
      if (committed !== undefined) { mkdirSync(join(dir, ".sitebrew")); writeFileSync(join(dir, KEY), committed); }
      git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "c");
      const sha = git("rev-parse", "HEAD");
      // What the (untrusted) site build produced, including a rogue rules file.
      writeFileSync(join(dir, "public/index.html"), `site ${n}`);
      writeFileSync(join(dir, "public", KEY), doc([{ from: "/rogue", to: "/x", status: 301 }]));
      const step = workflow.jobs.build.steps[index];
      const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], { cwd: dir, encoding: "utf8",
        env: { ...process.env, SOURCE_COMMIT: sha, SITE_DIR: "public", PATH_RULES_HANDOFF: ".path-rules-handoff.json" } });
      if (r.status !== 0) throw new Error(r.stderr);
      if (tamper) tamper(dir);
      store.puts = [];
      store.failOn = failContent ? /index\.html$/ : undefined;
      const logs = [];
      const expectedMarker = marker ? expectedBuildMarker({ sourceCommit: deployCommit ?? sha, runId: String(n), runAttempt: "1" }) : undefined;
      if (marker) { mkdirSync(join(dir, "public/.sitebrew"), { recursive: true }); writeFileSync(join(dir, "public/.sitebrew/build.json"), expectedMarker); }
      await uploadDirectoryToR2({ directory: join(dir, "public"), accountId: "a", bucket: "b", prefix: "sites/p/", accessKeyId: "k", secretAccessKey: "s",
        expectedMarker, fetchImpl: store.fetch, sleep: async () => {}, log: (l) => logs.push(l),
        pathRules: { handoff: readFileSync(join(dir, ".path-rules-handoff.json")), expectedCommit: deployCommit ?? sha } });
      return { logs, puts: store.puts };
    }
    const stored = () => store.objects.get(`sites/p/${KEY}`);

    const first = doc([{ from: "/b", to: "/x", status: 301 }, { from: "/a", to: "/y", status: 200 }]);
    let r = await deploy({ committed: first });
    assert.deepEqual(stored(), first);
    assert.deepEqual(r.puts, ["sites/p/index.html", `sites/p/${KEY}`], "content, then rules; never a doubled sites/");
    assert.match(r.logs.join("\n"), /committed document/);

    const second = doc([{ from: "/c", to: "/z", status: 302 }]);
    await deploy({ committed: second, marker: true });
    assert.deepEqual(stored(), second, "replacement");
    assert.deepEqual(store.puts, ["sites/p/index.html", `sites/p/${KEY}`, "sites/p/.sitebrew/build.json"], "content → rules → marker");

    r = await deploy({ committed: emptyDoc });
    assert.deepEqual(stored(), emptyDoc);
    assert.match(r.logs.join("\n"), /committed-empty document/);
    assert.doesNotMatch(r.logs.join("\n"), /generated empty/);

    await deploy({ committed: second });
    r = await deploy({});
    assert.deepEqual(stored(), emptyDoc, "stale document replaced by the generated empty one");
    assert.match(r.logs.join("\n"), /generated empty document: the commit has no path-rules artifact/);

    await deploy({ committed: second });
    await assert.rejects(deploy({ committed: '{ "version": 1, "rules": [] }\n' }), /canonical/);
    assert.deepEqual(stored(), second, "malformed artifact fails the build step; stored document unchanged");
    await assert.rejects(deploy({ committed: second, deployCommit: "b".repeat(40) }), /not the commit being deployed/);
    await assert.rejects(deploy({ committed: second, tamper: (dir) => writeFileSync(join(dir, "public", KEY), emptyDoc) }), /SHA-256 does not match/);
    await assert.rejects(deploy({ committed: second, tamper: (dir) => rmSync(join(dir, "public", KEY)) }), /missing from the restored/);
    await assert.rejects(deploy({ committed: second, tamper: (dir) => rmSync(join(dir, ".path-rules-handoff.json")) }), /ENOENT/);
    await assert.rejects(deploy({ tamper: (dir) => { mkdirSync(join(dir, "public/.sitebrew"), { recursive: true }); writeFileSync(join(dir, "public", KEY), second); } }), /present although/);
    assert.deepEqual(stored(), second, "a transfer failure never falls back to empty");

    await assert.rejects(deploy({ committed: first, failContent: true }), /index\.html answered 500/);
    assert.deepEqual(stored(), second, "failed content upload leaves the previous rules untouched");
    assert.deepEqual(store.puts, Array(5).fill("sites/p/index.html"), "transient 500 is retried, then fails");
  });
}
