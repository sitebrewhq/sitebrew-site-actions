import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const dir = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const pool = ["self-hosted", "linux", "x64", "railway"];
const nodeInstall = /sha256sum -c -/;
// Jobs moved off Blacksmith; the others already ran on the pool and are unchanged.
const migrated = new Set(["build.yml:build", "build.yml:deploy", "build.yml:cleanup-build", "build.yml:cleanup",
  "sitebrew.yml:deploy", "sitebrew.yml:cleanup", "ci.yml:test", "promote.yml:raw-gate", "promote.yml:promote"]);

for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
  const workflow = parse(readFileSync(dir + file, "utf8"));
  for (const [name, job] of Object.entries(workflow.jobs)) {
    test(`${file}: ${name} runs on the Railway pool`, () => {
      assert.deepEqual(job["runs-on"], pool);
    });
    // Jobs without a container need Node.js installed by a pinned run: step.
    if (migrated.has(`${file}:${name}`)) {
      test(`${file}: ${name} installs checksum-pinned Node.js first`, () => {
        const step = job.steps[0];
        assert.match(step.name, /Install Node\.js/);
        assert.equal(step.uses, undefined);
        assert.match(step.run, nodeInstall);
      });
    }
  }
}
