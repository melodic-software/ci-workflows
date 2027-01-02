import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildContextManifest,
  formatUntrustedIssueArtifactDocument,
  formatUntrustedPrefetchedDocument,
  prefetchFilenameForUrl,
} from "#automation-core/capabilities/ad-hoc";

import { stageBranchDiff } from "./prepare-branch-diff.mjs";
import { prepareCapabilityInstructions } from "./prepare-prompts.mjs";

export async function stageContextFiles({
  decision,
  params,
  closesIssue,
  fetchIssueArtifact,
  fetchUrl,
  loadCapabilityInstructions = prepareCapabilityInstructions,
}) {
  if (!decision.shouldRun || !decision.context) {
    return { artifactName: "", context: decision.context };
  }
  const stagedInstructions = loadCapabilityInstructions({
    capability: decision.context.capability,
    mode: decision.context.mode,
  });
  const instructedContext = stagedInstructions
    ? {
        ...decision.context,
        capability_instructions_file: stagedInstructions.contextPath,
        upstream_prompts_sha: stagedInstructions.sourceCommit,
      }
    : decision.context;
  mkdirSync(params.contextDir, { recursive: true });
  const branchDiff = await stageBranchDiff({ context: instructedContext, params });
  const stagedContext = branchDiff
    ? { ...instructedContext, branch_diff: branchDiff }
    : instructedContext;
  if (stagedInstructions) {
    writeFileSync(
      path.join(params.contextDir, stagedInstructions.fileName),
      stagedInstructions.content,
      "utf8",
    );
  }
  writeFileSync(
    path.join(params.contextDir, "context.json"),
    `${JSON.stringify(stagedContext, null, 2)}\n`,
  );
  if (decision.parsedArtifactRef) {
    const rawArtifact = fetchIssueArtifact({
      ref: decision.parsedArtifactRef,
      token: params.token,
      currentRepository: params.repository,
    });
    writeFileSync(
      path.join(params.contextDir, "untrusted-issue-artifact.md"),
      formatUntrustedIssueArtifactDocument(decision.parsedArtifactRef, rawArtifact),
    );
  }
  const prefetchedRecords = [];
  if (decision.context.prefetch_urls.length > 0) {
    const fetchedDir = path.join(params.contextDir, "fetched");
    mkdirSync(fetchedDir, { recursive: true });
    for (let i = 0; i < decision.context.prefetch_urls.length; i += 1) {
      const url = decision.context.prefetch_urls[i];
      const rawText = await fetchUrl(url, {
        allowedPrefetchHosts: params.allowedPrefetchHosts,
        repository: params.repository,
      });
      const doc = formatUntrustedPrefetchedDocument(url, rawText);
      const fileName = prefetchFilenameForUrl(url, i);
      writeFileSync(path.join(fetchedDir, fileName), doc.content);
      prefetchedRecords.push({
        url,
        path: `.automation-context/fetched/${fileName}`,
        bytes: doc.bytes,
        sha256: doc.sha256,
      });
    }
  }
  if (prefetchedRecords.length > 0 || decision.context.context_repos.length > 0) {
    const manifest = buildContextManifest({ contextRepos: [], prefetchedUrls: prefetchedRecords });
    writeFileSync(
      path.join(params.contextDir, "MANIFEST.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  const issue = closesIssue ? `-issue-${closesIssue}` : "";
  return {
    artifactName: `automation-ad-hoc-context-${stagedContext.capability}-${stagedContext.mode}${issue}-${params.runId}-${params.runAttempt}`,
    context: stagedContext,
  };
}
