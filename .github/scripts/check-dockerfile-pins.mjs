import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIGEST_REF = /^[^\s]+@sha256:[0-9a-f]{64}$/u;

function logicalLines(content, errors, label) {
  const joined = [];
  let buffer = "";
  let inDirectives = true;
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (inDirectives && /^#\s*escape\s*=/iu.test(trimmed)) {
      errors.push(`${label}: custom # escape= parser directive is not permitted`);
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    if (!buffer && trimmed === "") continue;
    inDirectives = false;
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

function isAllowedStageOrDigest(ref, state) {
  const isStageIndex = /^\d+$/u.test(ref) && Number(ref) < state.stageCount;
  const isStageName = state.stageNames.has(ref.toLowerCase());
  return isStageIndex || isStageName || DIGEST_REF.test(ref);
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
  for (const token of rest.trim().split(/\s+/u)) {
    if (!token.startsWith("--")) break;
    const match = /^--from=(.+)$/iu.exec(token);
    if (match && !isAllowedStageOrDigest(match[1], state)) {
      state.errors.push(
        `${state.label}: external COPY --from reference must be pinned by @sha256 digest: ${match[1]}`,
      );
    }
  }
}

function validateRunMounts(rest, state) {
  for (const token of rest.trim().split(/\s+/u)) {
    if (!token.startsWith("--")) break;
    const mountMatch = /^--mount=(.+)$/iu.exec(token);
    if (!mountMatch) continue;
    if (/["']/u.test(mountMatch[1])) {
      state.errors.push(`${state.label}: quoted RUN --mount options are not permitted`);
      continue;
    }
    for (const part of mountMatch[1].split(",")) {
      const fromMatch = /^from=(.+)$/iu.exec(part.trim());
      if (fromMatch && !isAllowedStageOrDigest(fromMatch[1], state)) {
        state.errors.push(
          `${state.label}: external RUN --mount from= reference must be pinned by @sha256 digest: ${fromMatch[1]}`,
        );
      }
    }
  }
}

function checkInstruction(line, state) {
  if (/^onbuild\s+/iu.test(line)) {
    state.errors.push(`${state.label}: ONBUILD instructions are not permitted`);
    return;
  }
  if (/^(?:run|copy|add)\s+.*<<-?\s*['"]?[A-Za-z_]/iu.test(line)) {
    state.errors.push(`${state.label}: heredoc instructions are not permitted`);
    return;
  }
  const fromMatch = /^from\s+(.+)$/iu.exec(line);
  if (fromMatch) {
    validateFromInstruction(fromMatch[1], state);
    return;
  }
  const copyMatch = /^copy\s+(.+)$/iu.exec(line);
  if (copyMatch) {
    validateCopyInstruction(copyMatch[1], state);
    return;
  }
  const runMatch = /^run\s+(.+)$/iu.exec(line);
  if (runMatch) {
    validateRunMounts(runMatch[1], state);
  }
}

export function validateDockerfilePins(content, label = "Dockerfile") {
  const state = { label, errors: [], stageNames: new Set(), stageCount: 0 };
  for (const line of logicalLines(content, state.errors, label)) {
    checkInstruction(line, state);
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
