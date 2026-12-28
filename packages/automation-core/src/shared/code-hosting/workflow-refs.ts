export const CI_WORKFLOWS_REPOSITORY = "melodic-software/ci-workflows";
export const FIRST_PARTY_WORKFLOW_REFS = Object.freeze({ branch: "main", tag: "v1" });

const { branch, tag } = FIRST_PARTY_WORKFLOW_REFS;
const branchRef = `refs/heads/${branch}`;
const tagRef = `refs/tags/${tag}`;
const workflowUse = /^(\.github\/workflows\/[^/@\\\s]+\.ya?ml)@([^@\s]+)$/u;

export function sharedWorkflowPath(
  uses: unknown,
  repository: string = CI_WORKFLOWS_REPOSITORY,
  resolvedRef?: unknown,
): string | null {
  const prefix = `${repository}/`;
  if (typeof uses !== "string" || !uses.startsWith(prefix)) return null;
  const [, path, ref] = workflowUse.exec(uses.slice(prefix.length)) ?? [];
  if (!path) return null;
  if (ref === branch || ref === branchRef) {
    return resolvedRef === undefined || resolvedRef === branchRef ? path : null;
  }
  if (repository === CI_WORKFLOWS_REPOSITORY && (ref === tag || ref === tagRef)) {
    return resolvedRef === undefined || resolvedRef === tagRef ? path : null;
  }
  return null;
}
