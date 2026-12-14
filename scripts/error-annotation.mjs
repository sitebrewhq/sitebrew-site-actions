/**
 * Builds the single `::error title=...::message` workflow-command line the R2
 * scripts print on failure, so the reason shows up as a job annotation (which
 * promote can read back) and never leaks credentials.
 */

const MAX_LENGTH = 300;
const CREDENTIAL_ENV = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_SESSION_TOKEN"];

/** Removes credential material and query strings from an error message. */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/(authorization|x-amz-security-token)\b[\s:="'>]*[^\r\n<"']*/gi, "$1 [redacted]")
    .replace(/Credential=[^\s,&"'<]*/gi, "Credential=[redacted]")
    .replace(/Signature=[^\s,&"'<]*/gi, "Signature=[redacted]")
    .replace(/\?[^\s"'<>]*/g, "");
}

/** Escapes per GitHub's workflow-command data rules and breaks up `::`. */
function escapeData(text) {
  return text
    .replace(/::/g, ": :")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

export function errorAnnotation(title, error, env = process.env) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const secrets = CREDENTIAL_ENV.map((name) => env[name]);
  let message = escapeData(redact(raw, secrets));
  if (message.length > MAX_LENGTH) {
    message = message.slice(0, MAX_LENGTH).replace(/%[0-9A-F]?$/, "");
  }
  return `::error title=${title}::${message}`;
}
