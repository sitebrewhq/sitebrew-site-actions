import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorAnnotation } from "./error-annotation.mjs";
import { expectedBuildMarker, uploadDirectoryToR2, writeBuildMarker } from "./upload-to-r2.mjs";

const SECRETS = { accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "s3cr3tValueXYZ", sessionToken: "SESSIONtokenABC" };
const ENV = { R2_ACCESS_KEY_ID: SECRETS.accessKeyId, R2_SECRET_ACCESS_KEY: SECRETS.secretAccessKey, R2_SESSION_TOKEN: SECRETS.sessionToken };

function assertWellFormed(line) {
  assert.ok(line.startsWith("::error title=upload-to-r2::"), line);
  assert.equal(line.split("\n").length, 1);
  assert.ok(!/\r/.test(line));
  assert.ok(line.slice("::error title=upload-to-r2::".length).indexOf("::") === -1, "no :: inside the message");
  assert.ok(line.length - "::error title=upload-to-r2::".length <= 300);
}

async function failUpload({ files = {}, fetchImpl, marker = true }) {
  const dir = await mkdtemp(join(tmpdir(), "site-actions-annot-"));
  try {
    const m = expectedBuildMarker({ sourceCommit: "a".repeat(40) });
    if (marker) await writeBuildMarker(dir, m);
    for (const [name, data] of Object.entries(files)) await writeFile(join(dir, name), data);
    await uploadDirectoryToR2({
      directory: dir, accountId: "acct", bucket: "b", prefix: "sites/x/", ...SECRETS,
      expectedMarker: marker ? m : undefined, fetchImpl, log: () => {},
    });
    assert.fail("expected the upload to fail");
  } catch (error) {
    if (error.code === "ERR_ASSERTION") throw error;
    return error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const LIST = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
const withList = (fn) => async (u, o) => (String(u).includes("list-type") ? resp(200, LIST) : fn(u, o));
const resp = (status, text = "", headers = {}) => ({ ok: status >= 200 && status < 300, status, text: async () => text, headers: new Headers(headers) });

test("content PUT 403 with an XML body echoing request headers is annotated and redacted", async () => {
  const body = `<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>denied\nline2 100% ::warning::x</Message>`
    + `<Authorization>AWS4-HMAC-SHA256 Credential=${SECRETS.accessKeyId}/20260101/auto/s3/aws4_request, SignedHeaders=host, Signature=abc123</Authorization>`
    + `<Header>x-amz-security-token: ${SECRETS.sessionToken}</Header><Secret>${SECRETS.secretAccessKey}</Secret>`
    + `<Url>https://r2.example/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=zzz</Url></Error>`;
  const error = await failUpload({ files: { "index.html": "hi" }, marker: false, fetchImpl: async () => resp(403, body) });
  const line = errorAnnotation("upload-to-r2", error, ENV);
  assertWellFormed(line);
  assert.match(line, /403/);
  for (const secret of [...Object.values(SECRETS), "abc123", "deadbeef", "X-Amz-Signature"]) assert.ok(!line.includes(secret), `leaked ${secret}`);
  assert.ok(!/authorization[^\n]*AWS4/i.test(line));
});

test("marker read 403, marker write 400 and CAS exhaustion each produce one annotation", async () => {
  const read = await failUpload({ fetchImpl: withList(async () => resp(403, "nope")) });
  assert.match(errorAnnotation("upload-to-r2", read, ENV), /reading build marker answered 403/);
  assertWellFormed(errorAnnotation("upload-to-r2", read, ENV));

  const write = await failUpload({ fetchImpl: withList(async (u, o) => (o.method === "GET" ? resp(404) : resp(400, "<Error>bad</Error>"))) });
  assert.match(errorAnnotation("upload-to-r2", write, ENV), /uploading build marker answered 400/);
  assertWellFormed(errorAnnotation("upload-to-r2", write, ENV));

  const cas = await failUpload({ fetchImpl: withList(async (u, o) => (o.method === "GET" ? resp(404) : resp(412))) });
  assert.match(errorAnnotation("upload-to-r2", cas, ENV), /CAS contention/);
  assertWellFormed(errorAnnotation("upload-to-r2", cas, ENV));
});

test("long messages are truncated, and delete-from-r2 uses its own title", () => {
  const line = errorAnnotation("delete-from-r2", new Error("x".repeat(1000) + "\n%"), ENV);
  assert.ok(line.startsWith("::error title=delete-from-r2::"));
  assert.ok(line.length - "::error title=delete-from-r2::".length <= 300);
});

test("main handlers print the annotation", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const f of ["upload-to-r2", "delete-from-r2"]) {
    const src = await readFile(new URL(`./${f}.mjs`, import.meta.url), "utf8");
    assert.ok(src.includes(`errorAnnotation("${f}", err)`), f);
  }
});
