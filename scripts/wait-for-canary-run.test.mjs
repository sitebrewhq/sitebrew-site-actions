import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForCandidateStatus } from "./wait-for-canary-run.mjs";

const fakeMintToken = (tokens = ["t1", "t2", "t3", "t4", "t5"]) => {
  let calls = 0;
  return { mintToken: async () => tokens[Math.min(calls++, tokens.length - 1)], get calls() { return calls; } };
};

test("waitForCandidateStatus resolves success as soon as a terminal state appears, minting a fresh token each attempt", async () => {
  const mint = fakeMintToken();
  let fetchCalls = 0;
  const sleeps = [];
  const conclusion = await waitForCandidateStatus({
    apiBaseUrl: "https://api.staging.sitebrew.app",
    audience: "sitebrew-actions-staging",
    sha: "cafef00d",
    maxAttempts: 5,
    mintToken: mint.mintToken,
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      assert.equal(url, "https://api.staging.sitebrew.app/v1/actions/canary-status");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, `Bearer t${fetchCalls}`);
      assert.deepEqual(JSON.parse(init.body), { sha: "cafef00d" });
      const conclusion = fetchCalls < 2 ? "pending" : "success";
      return { ok: true, json: async () => ({ conclusion }) };
    },
    sleepImpl: async (ms) => sleeps.push(ms),
  });
  assert.equal(conclusion, "success");
  assert.equal(fetchCalls, 2);
  assert.equal(mint.calls, 2, "a fresh token must be minted for every attempt, not reused");
  assert.deepEqual(sleeps, [15000]);
});

test("waitForCandidateStatus reports failure without waiting out the rest of maxAttempts", async () => {
  const mint = fakeMintToken();
  let calls = 0;
  const conclusion = await waitForCandidateStatus({
    apiBaseUrl: "https://api.staging.sitebrew.app",
    audience: "a",
    sha: "s",
    maxAttempts: 10,
    mintToken: mint.mintToken,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ conclusion: "failure" }) };
    },
    sleepImpl: async () => {
      throw new Error("should not sleep once a terminal conclusion is known");
    },
  });
  assert.equal(conclusion, "failure");
  assert.equal(calls, 1);
});

test("waitForCandidateStatus gives up and reports timeout after maxAttempts, sleeping between but not after the last attempt", async () => {
  const mint = fakeMintToken();
  let sleepCount = 0;
  let fetchCount = 0;
  const conclusion = await waitForCandidateStatus({
    apiBaseUrl: "https://api.staging.sitebrew.app",
    audience: "a",
    sha: "s",
    maxAttempts: 3,
    mintToken: mint.mintToken,
    fetchImpl: async () => {
      fetchCount += 1;
      return { ok: true, json: async () => ({ conclusion: "pending" }) };
    },
    sleepImpl: async () => {
      sleepCount += 1;
    },
  });
  assert.equal(conclusion, "timeout");
  assert.equal(fetchCount, 3);
  assert.equal(sleepCount, 2);
});

test("waitForCandidateStatus throws on a non-ok response instead of treating it as pending", async () => {
  const mint = fakeMintToken();
  await assert.rejects(
    waitForCandidateStatus({
      apiBaseUrl: "https://api.staging.sitebrew.app",
      audience: "a",
      sha: "s",
      mintToken: mint.mintToken,
      fetchImpl: async () => ({ ok: false, status: 502, text: async () => "GitHub answered 500" }),
    }),
    /502/,
  );
});

const runWith = async (body, extra = {}) => {
  const logs = [];
  const conclusion = await waitForCandidateStatus({
    apiBaseUrl: "https://api", audience: "a", sha: "s", maxAttempts: 2,
    mintToken: async () => "t",
    fetchImpl: async () => ({ ok: true, json: async () => body }),
    sleepImpl: async () => {},
    log: (l) => logs.push(l),
    ...extra,
  });
  return { conclusion, logs };
};

test("failure with run_url and failed prints url, one line per entry and one ::error::", async () => {
  const { conclusion, logs } = await runWith({
    conclusion: "failure",
    run_url: "https://github.com/o/r/actions/runs/1",
    failed: [{ job: "build", step: "Hugo" }, { job: "raw", step: "Upload" }],
  });
  assert.equal(conclusion, "failure");
  assert.deepEqual(logs, [
    "canary run: https://github.com/o/r/actions/runs/1",
    "failed job: build / step: Hugo",
    "failed job: raw / step: Upload",
    "::error::canary failed in job build, step Hugo",
  ]);
});

test("failure without the fields prints nothing extra", async () => {
  const { conclusion, logs } = await runWith({ conclusion: "failure" });
  assert.equal(conclusion, "failure");
  assert.deepEqual(logs, []);
});

test("success prints nothing extra even if fields are present", async () => {
  const { conclusion, logs } = await runWith({ conclusion: "success", run_url: "u", failed: [{ job: "j", step: "s" }] });
  assert.equal(conclusion, "success");
  assert.deepEqual(logs, []);
});

test("timeout prints nothing extra", async () => {
  const { conclusion, logs } = await runWith({ conclusion: "pending" });
  assert.equal(conclusion, "timeout");
  assert.deepEqual(logs, []);
});

test("failed[].step with ::error:: and newline is printed neutralised", async () => {
  const { logs } = await runWith({
    conclusion: "failure",
    failed: [{ job: "j\x1b[31m", step: "x\n::error::pwned" }],
  });
  assert.equal(logs.length, 2);
  for (const l of logs) {
    assert.ok(!/[\u0000-\u001f]/.test(l), "no control characters");
    assert.ok(!l.slice(2).includes("::") || l.startsWith("::error::canary failed in job"), l);
    assert.equal(l.indexOf("::error::pwned"), -1);
  }
  assert.equal(logs[0], "failed job: j\\x1b[31m / step: x\\n: :error: :pwned");
  assert.equal(logs.filter((l) => l.startsWith("::error::")).length, 1);
});

test("failed entries print their messages, neutralised; absent messages leave output unchanged", async () => {
  const run = async (failed) => {
    const logs = [];
    await waitForCandidateStatus({
      apiBaseUrl: "https://api", audience: "a", sha: "s", maxAttempts: 1,
      mintToken: async () => "t",
      fetchImpl: async () => ({ ok: true, json: async () => ({ conclusion: "failure", failed }) }),
      log: (line) => logs.push(line),
    });
    return logs;
  };
  const withMessages = await run([{ job: "deploy / deploy", step: "Upload site to R2", messages: ["uploading k answered 403\n::warning::pwned"] }]);
  assert.ok(withMessages.includes("failed job: deploy / deploy / step: Upload site to R2"));
  const msg = withMessages.find((l) => l.includes("pwned"));
  assert.equal(msg, "  message: uploading k answered 403\\n: :warning: :pwned");
  assert.ok(withMessages.every((l) => !l.includes("\n") && !l.startsWith("::warning")));
  const without = await run([{ job: "j", step: "s" }]);
  assert.deepEqual(without, ["failed job: j / step: s", "::error::canary failed in job j, step s"]);
});
