import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  promptOverridePath,
  SECTIONED_PROMPT_STAGES,
  stagedPromptPath,
} from "#automation-core/config";
import { composePrompt, parsePromptSections } from "#automation-core/presentation";

import {
  BUNDLED_ROOT,
  resolvePromptOrSchemaFile,
} from "../actions/run-automation-core/commands/shared.ts";
import {
  createGitRunner,
  readBranchFile,
  resolveDefaultBranchTip,
} from "./stage-default-branch.mjs";
import { collectPolicyTargetDirs } from "./stage-security-coverage.mjs";

function decodeText(file, buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch (cause) {
    throw new Error(`${file}: the file is not valid UTF-8. Fix: save it as UTF-8.`, { cause });
  }
}

function readBundledBase(promptFile) {
  const read = (file) =>
    fs.readFileSync(
      resolvePromptOrSchemaFile(
        { workspaceDir: BUNDLED_ROOT, bundledRoot: BUNDLED_ROOT, allowWorkspaceOverride: false },
        file,
      ),
      "utf8",
    );
  const manifest = JSON.parse(read(promptFile.replace(/\.md$/u, ".manifest.json")));
  return { base: read(promptFile), sections: parsePromptSections(manifest.sections) };
}

/** Compose the prompt of one stage from the bundled base and the override file of one commit. */
export function composeStagePrompt(git, commit, stage, promptFile) {
  const file = promptOverridePath(stage);
  const { sha = "", buffer, problem } = readBranchFile(git, commit, file);
  if (problem) {
    throw new Error(
      `${file}: ${problem}. Fix: commit it as a plain, non-executable file in plain folders, or delete it. If it is one already, re-run the job.`,
    );
  }
  const { base, sections } = readBundledBase(promptFile);
  const override = buffer ? decodeText(file, buffer) : null;
  return { text: composePrompt(base, sections, override, file), file, sha };
}

function composeFromDefaultBranch(git, tip, stage, promptFile) {
  try {
    return composeStagePrompt(git, tip, stage, promptFile);
  } catch (cause) {
    throw new Error(
      `The ${stage} prompt cannot be built, so no AI review runs. ${cause.message} The file is read from the default branch, so the reviews of the repair do not run either: see "When a check itself is broken" in docs/automation-policy.md of melodic-software/ci-workflows. Not a fix: a review without the repository's sections.`,
      { cause },
    );
  }
}

/** Stage the composed prompt of every sectioned stage beside the review policy files. */
export function handleReviewPrompts(env) {
  const promptFiles = JSON.parse(env.PROMPT_FILES);
  const dirs = collectPolicyTargetDirs(env.CONTEXT_DIR, env.PARTITIONS_OUT_DIR);
  const git = createGitRunner(env);
  const tip = resolveDefaultBranchTip(
    git,
    env.DEFAULT_BRANCH,
    env.OWNER_THREAT_MODEL_PREFETCHED === "true",
  );
  if (!tip) {
    throw new Error(
      "The default branch cannot be read, so it is unknown whether this repository has its own review sections, and no AI review runs. Fix: re-run the job.",
    );
  }
  for (const stage of SECTIONED_PROMPT_STAGES) {
    const { text, file, sha } = composeFromDefaultBranch(git, tip, stage, promptFiles[stage]);
    for (const dir of dirs) {
      fs.writeFileSync(path.join(dir, path.basename(stagedPromptPath(stage))), text, "utf8");
    }
    process.stdout.write(
      `review-prompts: ${stage} uses ${sha ? `${file} (${sha})` : "no override"}\n`,
    );
  }
  return "";
}
