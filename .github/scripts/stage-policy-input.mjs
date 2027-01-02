import fs from "node:fs";
import path from "node:path";

const POLICY_INPUT_FILE_NAME = "policy-input.json";

export function readJsonObject(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

export function stagePolicyInputFile(env) {
  if (!env.CONTEXT_DIR) return;
  const meta = readJsonObject(env.META_FILE);
  const risk = readJsonObject(env.RISK_FILE);
  const payload = {
    filesTruncated: !meta || !Array.isArray(risk?.files) || Boolean(risk.filesTruncated),
    commitsTruncated: Boolean(meta?.commitsTruncated || risk?.commitsTruncated),
  };
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, POLICY_INPUT_FILE_NAME),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}

export function readStagedTruncationFlags(contextDir) {
  const staged = contextDir ? readJsonObject(path.join(contextDir, POLICY_INPUT_FILE_NAME)) : null;
  const isTruncated = (flag) => (typeof flag === "boolean" ? flag : true);
  return Object.freeze({
    filesTruncated: isTruncated(staged?.filesTruncated),
    commitsTruncated: isTruncated(staged?.commitsTruncated),
  });
}
