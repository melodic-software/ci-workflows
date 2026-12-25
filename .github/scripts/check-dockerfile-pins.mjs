import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIGEST_REF = /^[^\s]+@sha256:[0-9a-f]{64}$/u;

function logicalLines(content) {
  const joined = [];
  let buffer = "";
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!buffer && (trimmed === "" || trimmed.startsWith("#"))) continue;
    if (trimmed.endsWith("\\")) {
      buffer += `${trimmed.slice(0, -1)} `;
    } else {
      joined.push(`${buffer}${trimmed}`.trim());
      buffer = "";
    }
  }
  if (buffer.trim()) joined.push(buffer.trim());
  return joined;
}

function parseFromInstruction(rest) {
  const tokens = rest.trim().split(/\s+/u);
  let idx = 0;
  while (idx < tokens.length && tokens[idx].startsWith("--")) {
    idx += 1;
  }
  const imageRef = tokens[idx] ?? "";
  let stageName = null;
  if (idx + 2 < tokens.length && tokens[idx + 1].toLowerCase() === "as") {
    stageName = tokens[idx + 2].toLowerCase();
  }
  return { imageRef, stageName };
}

function parseCopyFrom(rest) {
  const tokens = rest.trim().split(/\s+/u);
  for (const token of tokens) {
    if (!token.startsWith("--")) break;
    const match = /^--from=(.+)$/iu.exec(token);
    if (match) return match[1];
  }
  return null;
}

function validateFromInstruction(rest, state) {
  const { imageRef, stageName } = parseFromInstruction(rest);
  const lowerRef = imageRef.toLowerCase();
  const allowedInternal = lowerRef === "scratch" || state.stageNames.has(lowerRef);
  if (!allowedInternal && !DIGEST_REF.test(imageRef)) {
    state.errors.push(
      `${state.label}: FROM base image must be pinned by @sha256 digest: ${imageRef}`,
    );
  }
  if (stageName) state.stageNames.add(stageName);
  state.stageCount += 1;
}

function validateCopyInstruction(rest, state) {
  const fromRef = parseCopyFrom(rest);
  if (!fromRef) return;
  const isStageIndex = /^\d+$/u.test(fromRef) && Number(fromRef) < state.stageCount;
  const isStageName = state.stageNames.has(fromRef.toLowerCase());
  if (!isStageIndex && !isStageName && !DIGEST_REF.test(fromRef)) {
    state.errors.push(
      `${state.label}: external COPY --from reference must be pinned by @sha256 digest: ${fromRef}`,
    );
  }
}

export function validateDockerfilePins(content, label = "Dockerfile") {
  const state = { label, errors: [], stageNames: new Set(), stageCount: 0 };

  for (const line of logicalLines(content)) {
    const fromMatch = /^from\s+(.+)$/iu.exec(line);
    if (fromMatch) {
      validateFromInstruction(fromMatch[1], state);
      continue;
    }
    const copyMatch = /^copy\s+(.+)$/iu.exec(line);
    if (copyMatch) {
      validateCopyInstruction(copyMatch[1], state);
    }
  }

  if (state.stageCount === 0) {
    state.errors.push(`${label}: Dockerfile contains no FROM instruction`);
  }
  return state.errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dockerfile = process.argv[2];
  if (!dockerfile) {
    throw new Error("Usage: check-dockerfile-pins.mjs <Dockerfile>");
  }
  const errors = validateDockerfilePins(fs.readFileSync(dockerfile, "utf8"), dockerfile);
  if (errors.length > 0) {
    for (const err of errors) {
      process.stderr.write(`::error::${err}\n`);
    }
    process.exit(1);
  }
}
