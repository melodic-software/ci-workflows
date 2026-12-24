export const SECTIONED_PROMPT_STAGES = Object.freeze([
  "code-review",
  "security-review",
  "merge-risk-classifier",
] as const);

export type SectionedPromptStage = (typeof SECTIONED_PROMPT_STAGES)[number];

export function promptOverridePath(stage: SectionedPromptStage): string {
  return `docs/review/${stage}.md`;
}

export function stagedPromptPath(stage: SectionedPromptStage): string {
  return `.automation-context/review-prompt-${stage}.md`;
}
