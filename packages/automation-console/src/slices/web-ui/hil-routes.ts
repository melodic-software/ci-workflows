/**
 * Authenticated local-only Human-in-the-Loop (HIL) HTTP handlers:
 * - `GET /api/session`
 * - `POST /api/hil/dispatch`
 * - `POST /api/hil/signal`
 */

import { execFile } from "node:child_process";
import type http from "node:http";
import type { SseEventPublisher } from "./console-types.ts";
import {
  ALLOWED_DISPATCH_INPUT_KEYS,
  ALLOWED_HIL_LABELS,
  ALLOWED_HIL_WORKFLOWS,
  buildDispatchLifecycleEvent,
  buildHilCapabilities,
  buildSignalLifecycleEvent,
  type HilExecFileImpl,
  type HilExecFileResult,
  type HilRouteOptions,
  isPlainObject,
  isValidGitRef,
  isValidRepositoryName,
  resolveAllowedSet,
  validateDispatchInputs,
} from "./hil-validators.ts";
import {
  isSameOriginRequest,
  readBoundedBody,
  validateCsrfAndOrigin,
} from "./loopback-security.ts";
import { scrubSecrets } from "./secret-scrub.ts";

export {
  ALLOWED_DISPATCH_INPUT_KEYS,
  ALLOWED_HIL_LABELS,
  ALLOWED_HIL_WORKFLOWS,
  type HilExecFileImpl,
  type HilExecFileResult,
  type HilRouteOptions,
};

export const MAX_HIL_BODY_BYTES = 8 * 1024;
const GH_EXEC_TIMEOUT_MS = 15_000;

export interface HilHandlerContext {
  readonly port: number;
  readonly csrfToken: string;
  readonly sseHub: SseEventPublisher;
  readonly sendJson: (
    statusCode: number,
    payload: Record<string, unknown>,
  ) => void;
  readonly hil?: HilRouteOptions | undefined;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { readonly shell: false; readonly timeout?: number | undefined },
): Promise<HilExecFileResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { shell: false, timeout: options.timeout ?? GH_EXEC_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export function handleSessionGet(
  req: http.IncomingMessage,
  ctx: HilHandlerContext,
): void {
  if (!isSameOriginRequest(req.headers, ctx.port)) {
    ctx.sendJson(403, { error: "Forbidden (cross-origin session request)" });
    return;
  }
  const caps = buildHilCapabilities(ctx.hil);
  ctx.sendJson(200, {
    schemaVersion: 1,
    csrfToken: ctx.csrfToken,
    capabilities: { dispatch: caps.dispatch, signal: caps.signal },
    allowedRepositories: caps.allowedRepos,
    allowedWorkflows: caps.allowedWorkflows,
    allowedLabels: [...ALLOWED_HIL_LABELS],
  });
}

async function readHilJsonBody(
  req: http.IncomingMessage,
  ctx: HilHandlerContext,
): Promise<Record<string, unknown> | null> {
  const contentType = (req.headers["content-type"] ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    req.resume();
    ctx.sendJson(415, {
      error: "Unsupported Media Type (use application/json)",
    });
    return null;
  }
  const bodyRes = await readBoundedBody(req, MAX_HIL_BODY_BYTES);
  if (!bodyRes.ok) {
    ctx.sendJson(bodyRes.status, { error: bodyRes.error });
    return null;
  }
  try {
    const parsed = JSON.parse(bodyRes.body) as unknown;
    if (!isPlainObject(parsed)) {
      ctx.sendJson(400, { error: "Request body must be a JSON object" });
      return null;
    }
    return parsed;
  } catch {
    ctx.sendJson(400, { error: "Malformed JSON body" });
    return null;
  }
}

export async function handleHilDispatchPost(
  req: http.IncomingMessage,
  ctx: HilHandlerContext,
): Promise<void> {
  const authCheck = validateCsrfAndOrigin(req.headers, ctx.port, ctx.csrfToken);
  if (!authCheck.ok) {
    req.resume();
    ctx.sendJson(authCheck.status, { error: authCheck.error });
    return;
  }
  const body = await readHilJsonBody(req, ctx);
  if (!body) return;

  const caps = buildHilCapabilities(ctx.hil);
  const repository = body.repository;
  if (!isValidRepositoryName(repository)) {
    ctx.sendJson(400, {
      error: "Invalid repository format (expected owner/repo)",
    });
    return;
  }
  if (!caps.dispatch || !caps.allowedRepos.includes(repository)) {
    ctx.sendJson(403, {
      error: "Forbidden (repository not allowlisted or dispatch disabled)",
    });
    return;
  }
  const workflow = body.workflow;
  if (
    typeof workflow !== "string" ||
    !new Set(caps.allowedWorkflows).has(workflow)
  ) {
    ctx.sendJson(400, {
      error: "Workflow is not in the HIL dispatch allowlist",
    });
    return;
  }
  const ref = body.ref === undefined ? "main" : body.ref;
  if (!isValidGitRef(ref, ctx.hil?.allowedRefs)) {
    ctx.sendJson(400, { error: "Invalid or disallowed git ref" });
    return;
  }
  const inputsCheck = validateDispatchInputs(
    body.inputs,
    resolveAllowedSet(
      ALLOWED_DISPATCH_INPUT_KEYS,
      ctx.hil?.allowedDispatchInputs,
    ),
  );
  if (!inputsCheck.ok) {
    ctx.sendJson(400, { error: inputsCheck.error });
    return;
  }

  const args: string[] = [
    "workflow",
    "run",
    workflow,
    "--repo",
    repository,
    "--ref",
    ref,
  ];
  for (const [key, value] of Object.entries(inputsCheck.inputs)) {
    args.push("-f", `${key}=${value}`);
  }
  const execImpl = ctx.hil?.execFileImpl ?? defaultExecFile;
  try {
    await execImpl("gh", args, { shell: false, timeout: GH_EXEC_TIMEOUT_MS });
  } catch (error) {
    ctx.sendJson(
      502,
      scrubSecrets({
        error: `gh workflow dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    return;
  }

  const nowIso = (ctx.hil?.nowIso ?? (() => new Date().toISOString()))();
  const event = buildDispatchLifecycleEvent({
    repository,
    workflow,
    ref,
    inputs: inputsCheck.inputs,
    nowIso,
  });
  const published = ctx.sseHub.publishEvent(event);
  ctx.sendJson(
    202,
    scrubSecrets({
      schemaVersion: 1,
      ok: true,
      dispatched: true,
      repository,
      workflow,
      ref,
      event: published?.data ?? event,
    }),
  );
}

export async function handleHilSignalPost(
  req: http.IncomingMessage,
  ctx: HilHandlerContext,
): Promise<void> {
  const authCheck = validateCsrfAndOrigin(req.headers, ctx.port, ctx.csrfToken);
  if (!authCheck.ok) {
    req.resume();
    ctx.sendJson(authCheck.status, { error: authCheck.error });
    return;
  }
  const body = await readHilJsonBody(req, ctx);
  if (!body) return;

  const caps = buildHilCapabilities(ctx.hil);
  const repository = body.repository;
  if (!isValidRepositoryName(repository)) {
    ctx.sendJson(400, {
      error: "Invalid repository format (expected owner/repo)",
    });
    return;
  }
  if (!caps.signal || !caps.allowedRepos.includes(repository)) {
    ctx.sendJson(403, {
      error: "Forbidden (repository not allowlisted or signal disabled)",
    });
    return;
  }
  const targetKind = body.targetKind;
  if (targetKind !== "issue" && targetKind !== "pull_request") {
    ctx.sendJson(400, {
      error: 'targetKind must be "issue" or "pull_request"',
    });
    return;
  }
  const targetNumber = body.targetNumber;
  if (
    typeof targetNumber !== "number" ||
    !Number.isSafeInteger(targetNumber) ||
    targetNumber <= 0 ||
    targetNumber > 9_999_999
  ) {
    ctx.sendJson(400, { error: "targetNumber must be a positive integer" });
    return;
  }
  const action = body.action;
  if (action !== "add-label" && action !== "remove-label") {
    ctx.sendJson(400, {
      error: 'action must be "add-label" or "remove-label"',
    });
    return;
  }
  const label = body.label;
  if (
    typeof label !== "string" ||
    !(ALLOWED_HIL_LABELS as readonly string[]).includes(label)
  ) {
    ctx.sendJson(400, { error: "label is not in the HIL signal allowlist" });
    return;
  }

  const ghCommand = targetKind === "issue" ? "issue" : "pr";
  const labelFlag = action === "add-label" ? "--add-label" : "--remove-label";
  const args = [
    ghCommand,
    "edit",
    String(targetNumber),
    "--repo",
    repository,
    labelFlag,
    label,
  ];
  const execImpl = ctx.hil?.execFileImpl ?? defaultExecFile;
  try {
    await execImpl("gh", args, { shell: false, timeout: GH_EXEC_TIMEOUT_MS });
  } catch (error) {
    ctx.sendJson(
      502,
      scrubSecrets({
        error: `gh signal update failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    return;
  }

  const nowIso = (ctx.hil?.nowIso ?? (() => new Date().toISOString()))();
  const event = buildSignalLifecycleEvent({
    repository,
    targetKind,
    targetNumber,
    action,
    label,
    nowIso,
  });
  const published = ctx.sseHub.publishEvent(event);
  ctx.sendJson(
    200,
    scrubSecrets({
      schemaVersion: 1,
      ok: true,
      repository,
      targetKind,
      targetNumber,
      action,
      label,
      event: published?.data ?? event,
    }),
  );
}
