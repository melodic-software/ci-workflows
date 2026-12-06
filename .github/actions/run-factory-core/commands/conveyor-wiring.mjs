/**
 * Conveyor runtime wiring subcommands for `run-factory-core`:
 * - `evaluate-intake-admission`: loads workspace `.out-of-scope/` + `SCOPE.md` safely and runs `evaluateIntakeAdmission`.
 * - `render-findings-proposals`: formats aggregated findings-buffer proposals into sanitized, marker-deduped issue drafts.
 * - `plan-dossier-compensation`: runs `planDossierCompensation` and renders a structured step summary on tracker failure.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

import {
  evaluateIntakeAdmission,
  matchOutOfScopeProposal,
  parseScopeKnowledgeBase,
  planDossierCompensation,
  renderStageStepSummary,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

const DEFAULT_SCOPE_PATHS = Object.freeze([".out-of-scope/", "SCOPE.md"]);
const DEFAULT_MAX_PROPOSALS = 5;

/**
 * Safely read `.out-of-scope/*.md` and `SCOPE.md` inside `workspaceDir`, ignoring symlinks or traversal outside root.
 * @param {string} workspaceDir
 * @param {readonly string[]} scopeMemoryPaths
 * @returns {Record<string, string>}
 */
function loadWorkspaceScopeFiles(workspaceDir, scopeMemoryPaths) {
  /** @type {Record<string, string>} */
  const files = {};
  if (!workspaceDir || !existsSync(workspaceDir)) return files;
  const root = realpathSync(path.resolve(workspaceDir));
  const withinRoot = (candidatePath) => {
    const rel = path.relative(root, candidatePath);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  for (const rawEntry of scopeMemoryPaths) {
    if (typeof rawEntry !== "string" || rawEntry.trim() === "") continue;
    const candidate = path.resolve(root, rawEntry);
    if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink()) {
      continue;
    }
    const realCandidate = realpathSync(candidate);
    if (!withinRoot(realCandidate)) continue;
    const stat = statSync(realCandidate);
    if (stat.isFile()) {
      const rel = path.relative(root, realCandidate).split(path.sep).join("/");
      files[rel] = readFileSync(realCandidate, "utf8");
    } else if (stat.isDirectory()) {
      for (const entry of readdirSync(realCandidate)) {
        if (!entry.endsWith(".md")) continue;
        const child = path.join(realCandidate, entry);
        if (lstatSync(child).isSymbolicLink()) continue;
        const realChild = realpathSync(child);
        if (!withinRoot(realChild) || !statSync(realChild).isFile()) continue;
        const rel = path.relative(root, realChild).split(path.sep).join("/");
        files[rel] = readFileSync(realChild, "utf8");
      }
    }
  }
  return files;
}

/** @param {string} raw @returns {string} */
function sanitizeIssueText(raw) {
  return String(raw ?? "")
    .replace(/\s*\u2014\s*/gu, " - ")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b");
}

/** @param {Record<string, any>} ctx */
function handleEvaluateIntakeAdmission(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
    ? payload.scopeMemoryPaths.filter(
        (p) => typeof p === "string" && p.trim() !== "",
      )
    : [...DEFAULT_SCOPE_PATHS];
  const scopeFiles =
    payload.scopeFiles && typeof payload.scopeFiles === "object"
      ? /** @type {Record<string, string>} */ (payload.scopeFiles)
      : loadWorkspaceScopeFiles(ctx.workspaceDir, scopeMemoryPaths);
  const scopeEntries = parseScopeKnowledgeBase(scopeFiles, scopeMemoryPaths);
  const title = String(payload.title ?? "");
  const body = String(payload.body ?? "");
  const scopeMatch = matchOutOfScopeProposal(
    { title, message: body },
    scopeEntries,
  );
  const labels = Array.isArray(payload.labels)
    ? payload.labels.map((l) => String(l ?? ""))
    : [];
  const decision = evaluateIntakeAdmission({
    title,
    body,
    ...(payload.issueType ? { issueType: payload.issueType } : {}),
    labels,
    needsHuman: Boolean(payload.needsHuman),
    isHumanAuthor: Boolean(payload.isHumanAuthor),
    isMainRed: Boolean(payload.isMainRed),
    isChangelog: Boolean(payload.isChangelog),
    conwipEnabled: Boolean(payload.conwipEnabled),
    ...(typeof payload.readyQueueCount === "number"
      ? { readyQueueCount: payload.readyQueueCount }
      : {}),
    ...(typeof payload.conwipHighWater === "number"
      ? { conwipHighWater: payload.conwipHighWater }
      : {}),
    ...(Array.isArray(payload.bypassLabels)
      ? { bypassLabels: payload.bypassLabels.map((l) => String(l ?? "")) }
      : {}),
    scopeEntries,
  });

  return {
    outputs: {
      "result-json": JSON.stringify({ ...decision, scopeMatch }),
      "intake-admitted": String(decision.admitted),
      "intake-bypassed-backpressure": String(decision.bypassedBackpressure),
      "intake-admission-reason": decision.reason,
      "scope-excluded": String(scopeMatch.excluded),
      "scope-exclusion-reason": scopeMatch.reason ?? "",
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderFindingsProposals(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  let rawProposals = Array.isArray(payload.proposals) ? payload.proposals : [];
  if (
    rawProposals.length === 0 &&
    typeof payload.aggregateResultJson === "string" &&
    payload.aggregateResultJson.trim() !== ""
  ) {
    const parsed = JSON.parse(payload.aggregateResultJson);
    if (Array.isArray(parsed?.proposals)) {
      rawProposals = parsed.proposals;
    }
  }
  const hasExplicitCap =
    payload.maxProposals !== undefined && payload.maxProposals !== null;
  const rawCap = hasExplicitCap ? Number(payload.maxProposals) : NaN;
  const selectedProposals =
    hasExplicitCap && Number.isFinite(rawCap) && rawCap > 0
      ? rawProposals.slice(
          0,
          Math.min(DEFAULT_MAX_PROPOSALS, Math.trunc(rawCap)),
        )
      : rawProposals;

  const drafts = selectedProposals.map((proposal) => {
    const signature = String(proposal.signature ?? proposal.ruleId ?? "smell");
    const ruleId = sanitizeIssueText(String(proposal.ruleId ?? "smell"));
    const category = sanitizeIssueText(
      String(proposal.category ?? "sweep-buffer"),
    );
    const hash = createHash("sha256")
      .update(signature)
      .digest("hex")
      .slice(0, 16);
    const marker = `<!-- factory-findings-proposal:${hash} -->`;
    const findingIds = Array.isArray(proposal.findingIds)
      ? proposal.findingIds.map((id) => sanitizeIssueText(String(id)))
      : [];
    const affectedPaths = Array.isArray(proposal.affectedPaths)
      ? proposal.affectedPaths.map((p) => sanitizeIssueText(String(p)))
      : [];
    const proposedAction = sanitizeIssueText(
      String(
        proposal.proposedAction ??
          `Add root-cause ${category} ratchet/fix for '${ruleId}'`,
      ),
    );
    const count = Number(proposal.occurrenceCount ?? findingIds.length);
    const title = `chore(sweep): root-cause ${category} fix for ${ruleId} (${count} findings)`;
    const body = [
      marker,
      "## Context",
      "",
      `Factory Sweep findings-buffer aggregated **${count}** recurring finding(s) for \`${ruleId}\` (\`${category}\`).`,
      "",
      "## Proposed work",
      "",
      `- ${proposedAction}`,
      ...(affectedPaths.length > 0
        ? [
            `- Affected paths: ${affectedPaths.map((p) => `\`${p}\``).join(", ")}`,
          ]
        : []),
      ...(findingIds.length > 0
        ? [`- Buffered findings: ${findingIds.join(", ")}`]
        : []),
      "",
      "## Acceptance criteria",
      "",
      `- [ ] Address root cause for \`${ruleId}\` via lint, ratchet, or architectural fix so recurring point fixes stop.`,
      "",
    ].join("\n");
    return { signature, marker, title, body };
  });

  return {
    outputs: {
      "result-json": JSON.stringify({ count: drafts.length, drafts }),
      "proposals-count": String(drafts.length),
      "proposals-json": JSON.stringify(drafts),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handlePlanDossierCompensation(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const plan = planDossierCompensation({
    issueNumber: Number(payload.issueNumber ?? 0),
    dossierBranch: String(payload.dossierBranch ?? ""),
    branchPushed: Boolean(payload.branchPushed),
    labelsAdded: Array.isArray(payload.labelsAdded)
      ? payload.labelsAdded.map((l) => String(l ?? ""))
      : [],
    labelsRemoved: Array.isArray(payload.labelsRemoved)
      ? payload.labelsRemoved.map((l) => String(l ?? ""))
      : [],
    trackerWriteError:
      typeof payload.trackerWriteError === "string" &&
      payload.trackerWriteError.trim() !== ""
        ? payload.trackerWriteError
        : null,
  });

  const summaryMarkdown = plan.compensationRequired
    ? renderStageStepSummary({
        stageId: `factory-dossier compensation (#${payload.issueNumber ?? "unknown"})`,
        status: "fail",
        summary: plan.summary,
        metrics: {
          branch: String(payload.dossierBranch ?? "none"),
          actions: plan.actions.join("; ") || "none",
        },
      })
    : "";

  return {
    outputs: {
      "result-json": JSON.stringify(plan),
      "compensation-required": String(plan.compensationRequired),
      "compensation-actions": JSON.stringify(plan.actions),
      "compensation-summary": plan.summary,
    },
    summaryMarkdown,
  };
}

export const CONVEYOR_WIRING_COMMANDS = [
  ["evaluate-intake-admission", handleEvaluateIntakeAdmission],
  ["render-findings-proposals", handleRenderFindingsProposals],
  ["plan-dossier-compensation", handlePlanDossierCompensation],
];
