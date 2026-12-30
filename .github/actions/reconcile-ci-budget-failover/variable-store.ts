import { type GitHubClientConfig, requestGitHubJson } from "./github-client.ts";
import { assertSpilloverOnlyPatches } from "./policy.ts";
import {
  ACTIVE_TIER_VARIABLE,
  type RoleVariablePatch,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
  WORKFLOWS_SWITCH_VARIABLE,
  type WorkflowsSwitchChange,
} from "./types.ts";

export const CANARY_VARIABLES = [...SPILLOVER_ROLE_VARIABLES, ACTIVE_TIER_VARIABLE] as const;

export interface RunnerVariableState {
  readonly activeTierId?: string;
  readonly activeTierSince?: Date;
  readonly workflowsDisabled?: string;
  readonly roleValues: Partial<Record<SpilloverRoleVariable, string>>;
}

export interface VariableStore {
  readonly scope: "organization" | "repository";
  readonly targetLabel: string;
  readRunnerState(): Promise<RunnerVariableState>;
  applySpilloverPatches(
    patches: readonly RoleVariablePatch[],
    nextTierId: string,
    workflowsSwitch: WorkflowsSwitchChange,
  ): Promise<number>;
  cleanupCanaryVariables?(pauseTierId: string): Promise<readonly string[]>;
}

interface VariableResponse {
  readonly name?: string;
  readonly value?: string;
  readonly updated_at?: string;
  readonly visibility?: string;
}

interface StoredVariable {
  readonly value: string;
  readonly updatedAt: Date;
  readonly visibility: string | undefined;
}

export interface ParsedTargetRepository {
  readonly owner: string;
  readonly repo: string;
}

const HTTP_NOT_FOUND = 404;

function assertSameOrganization(
  organization: string | undefined,
  owner: string,
  targetRepo: string,
): void {
  const expectedOrg = organization?.trim() ?? "";
  if (expectedOrg.length > 0 && owner.toLowerCase() !== expectedOrg.toLowerCase()) {
    throw new Error(
      `Refused cross-organization target-repo '${targetRepo}': owner '${owner}' does not match organization '${expectedOrg}'.`,
    );
  }
}

export function parseTargetRepository(
  organization: string | undefined,
  targetRepo: string,
): ParsedTargetRepository {
  const trimmed = targetRepo.trim();
  if (trimmed.length === 0) {
    throw new Error("target-repo must be a non-empty repository name");
  }
  const parts = trimmed.split("/").map((segment) => segment.trim());
  if (parts.length === 1) {
    const owner = organization?.trim() ?? "";
    const repo = parts[0] ?? "";
    if (owner.length === 0 || repo.length === 0) {
      throw new Error(
        `target-repo '${targetRepo}' requires organization when not specified as owner/repo`,
      );
    }
    return { owner, repo };
  }
  const [owner = "", repo = ""] = parts;
  if (parts.length !== 2 || owner.length === 0 || repo.length === 0) {
    throw new Error(`Invalid target-repo '${targetRepo}'; expected repo or owner/repo`);
  }
  assertSameOrganization(organization, owner, targetRepo);
  return { owner, repo };
}

async function readVariableAtPath(
  config: GitHubClientConfig,
  collectionPath: string,
  variableName: string,
): Promise<StoredVariable | undefined> {
  const encodedName = encodeURIComponent(variableName);
  const response = await requestGitHubJson(config, "GET", `${collectionPath}/${encodedName}`);
  if (response.data === null) {
    return undefined;
  }
  const { value, updated_at, visibility } = response.data as VariableResponse;
  return typeof value === "string"
    ? { value, updatedAt: new Date(updated_at ?? ""), visibility }
    : undefined;
}

async function readStateAtPath(
  config: GitHubClientConfig,
  collectionPath: string,
): Promise<RunnerVariableState> {
  const roleValues: Partial<Record<SpilloverRoleVariable, string>> = {};
  for (const variableName of SPILLOVER_ROLE_VARIABLES) {
    const role = await readVariableAtPath(config, collectionPath, variableName);
    if (role !== undefined) {
      roleValues[variableName] = role.value;
    }
  }
  const workflowsSwitch = await readVariableAtPath(
    config,
    collectionPath,
    WORKFLOWS_SWITCH_VARIABLE,
  );
  const switchState =
    workflowsSwitch === undefined ? {} : { workflowsDisabled: workflowsSwitch.value };
  const activeTier = await readVariableAtPath(config, collectionPath, ACTIVE_TIER_VARIABLE);
  if (activeTier === undefined) {
    return { roleValues, ...switchState };
  }
  if (Number.isNaN(activeTier.updatedAt.getTime())) {
    throw new Error(`${ACTIVE_TIER_VARIABLE} has no readable updated_at`);
  }
  return {
    activeTierId: activeTier.value,
    activeTierSince: activeTier.updatedAt,
    roleValues,
    ...switchState,
  };
}

export class OrgVariableStore implements VariableStore {
  readonly scope = "organization" as const;
  readonly targetLabel: string;
  readonly #config: GitHubClientConfig;
  readonly #collectionPath: string;

  constructor(organization: string, config: GitHubClientConfig) {
    this.targetLabel = organization;
    this.#config = config;
    this.#collectionPath = `/orgs/${encodeURIComponent(organization)}/actions/variables`;
  }

  async readRunnerState(): Promise<RunnerVariableState> {
    return readStateAtPath(this.#config, this.#collectionPath);
  }

  async applySpilloverPatches(
    patches: readonly RoleVariablePatch[],
    nextTierId: string,
    workflowsSwitch: WorkflowsSwitchChange,
  ): Promise<number> {
    assertSpilloverOnlyPatches(patches);
    // Why: the switch stops the jobs, so it is on before any role names a GitHub runner again. The tier comes first, because it lets the next run finish an interrupted change.
    if (workflowsSwitch === "turn-on") {
      const { visibility } = await this.#requireOrgVariable(WORKFLOWS_SWITCH_VARIABLE);
      if (visibility !== "private") {
        throw new Error(
          `Refused to turn ${WORKFLOWS_SWITCH_VARIABLE} on: its visibility is '${visibility ?? "unknown"}', so public repositories would stop too. Fix: set it to 'private' in github-iac.`,
        );
      }
      await this.#upsertActiveTierVariable(nextTierId);
      await this.#patchExistingOrgVariable(WORKFLOWS_SWITCH_VARIABLE, "true");
    }
    for (const patch of patches) {
      await this.#patchExistingOrgVariable(patch.variable, patch.nextValue);
    }
    if (workflowsSwitch === "turn-off") {
      await this.#patchExistingOrgVariable(WORKFLOWS_SWITCH_VARIABLE, "false");
    }
    if (workflowsSwitch !== "turn-on") {
      await this.#upsertActiveTierVariable(nextTierId);
    }
    return patches.length;
  }

  async #requireOrgVariable(variableName: string): Promise<StoredVariable> {
    const existing = await readVariableAtPath(this.#config, this.#collectionPath, variableName);
    if (existing === undefined) {
      throw new Error(
        `Refused to create missing organization variable '${variableName}' with broad visibility; provision it via github-iac first.`,
      );
    }
    return existing;
  }

  async #patchExistingOrgVariable(variableName: string, value: string): Promise<void> {
    await this.#requireOrgVariable(variableName);
    const encodedName = encodeURIComponent(variableName);
    await requestGitHubJson(this.#config, "PATCH", `${this.#collectionPath}/${encodedName}`, {
      name: variableName,
      value,
    });
  }

  async #upsertActiveTierVariable(nextTierId: string): Promise<void> {
    const existing = await readVariableAtPath(
      this.#config,
      this.#collectionPath,
      ACTIVE_TIER_VARIABLE,
    );
    if (existing === undefined) {
      await requestGitHubJson(this.#config, "POST", this.#collectionPath, {
        name: ACTIVE_TIER_VARIABLE,
        value: nextTierId,
        visibility: "private",
      });
      return;
    }
    const encodedName = encodeURIComponent(ACTIVE_TIER_VARIABLE);
    await requestGitHubJson(this.#config, "PATCH", `${this.#collectionPath}/${encodedName}`, {
      name: ACTIVE_TIER_VARIABLE,
      value: nextTierId,
    });
  }
}

export class RepoVariableStore implements VariableStore {
  readonly scope = "repository" as const;
  readonly targetLabel: string;
  readonly #config: GitHubClientConfig;
  readonly #repositoryPath: string;
  readonly #collectionPath: string;

  constructor(owner: string, repo: string, config: GitHubClientConfig) {
    this.targetLabel = `${owner}/${repo}`;
    this.#config = config;
    this.#repositoryPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    this.#collectionPath = `${this.#repositoryPath}/actions/variables`;
  }

  async readRunnerState(): Promise<RunnerVariableState> {
    return readStateAtPath(this.#config, this.#collectionPath);
  }

  async applySpilloverPatches(
    patches: readonly RoleVariablePatch[],
    nextTierId: string,
    workflowsSwitch: WorkflowsSwitchChange,
  ): Promise<number> {
    assertSpilloverOnlyPatches(patches);
    if (workflowsSwitch === "turn-on") {
      await this.#requireNonPublicRepository();
      await this.#writeRepoVariable(ACTIVE_TIER_VARIABLE, nextTierId);
      await this.#writeRepoVariable(WORKFLOWS_SWITCH_VARIABLE, "true");
    }
    for (const patch of patches) {
      await this.#writeRepoVariable(patch.variable, patch.nextValue);
    }
    // Why: deleted instead of set to false, because a repository value would override the organization's switch.
    if (workflowsSwitch === "turn-off") {
      await this.#deleteRepoVariable(WORKFLOWS_SWITCH_VARIABLE);
    }
    if (workflowsSwitch !== "turn-on") {
      await this.#writeRepoVariable(ACTIVE_TIER_VARIABLE, nextTierId);
    }
    return patches.length;
  }

  async #requireNonPublicRepository(): Promise<void> {
    const { data } = await requestGitHubJson(this.#config, "GET", this.#repositoryPath);
    const visibility = (data as VariableResponse | null)?.visibility;
    if (visibility !== "private" && visibility !== "internal") {
      throw new Error(
        `Refused to turn ${WORKFLOWS_SWITCH_VARIABLE} on in '${this.targetLabel}': its visibility is '${visibility ?? "unknown"}'. Only private repositories use the budget.`,
      );
    }
  }

  async cleanupCanaryVariables(pauseTierId: string): Promise<readonly string[]> {
    const activeTier = await readVariableAtPath(
      this.#config,
      this.#collectionPath,
      ACTIVE_TIER_VARIABLE,
    );
    if (activeTier === undefined) {
      const existingRoles: string[] = [];
      for (const roleName of SPILLOVER_ROLE_VARIABLES) {
        const existing = await readVariableAtPath(this.#config, this.#collectionPath, roleName);
        if (existing !== undefined) {
          existingRoles.push(roleName);
        }
      }
      if (existingRoles.length > 0) {
        throw new Error(
          `Refused cleanup-canary on '${this.targetLabel}': ${ACTIVE_TIER_VARIABLE} is absent while ${existingRoles.join(", ")} exist (preserving manual repository pins).`,
        );
      }
      return Object.freeze([]);
    }

    const ownsWorkflowsSwitch = activeTier.value === pauseTierId;
    const deleted: string[] = [];
    for (const variableName of [
      ...(ownsWorkflowsSwitch ? [WORKFLOWS_SWITCH_VARIABLE] : []),
      ...CANARY_VARIABLES,
    ]) {
      if (await this.#deleteRepoVariable(variableName)) {
        deleted.push(variableName);
      }
    }
    return Object.freeze(deleted);
  }

  async #deleteRepoVariable(variableName: string): Promise<boolean> {
    const encodedName = encodeURIComponent(variableName);
    const response = await requestGitHubJson(
      this.#config,
      "DELETE",
      `${this.#collectionPath}/${encodedName}`,
    );
    return response.status !== HTTP_NOT_FOUND;
  }

  async #writeRepoVariable(variableName: string, value: string): Promise<void> {
    const existing = await readVariableAtPath(this.#config, this.#collectionPath, variableName);
    if (existing === undefined) {
      await requestGitHubJson(this.#config, "POST", this.#collectionPath, {
        name: variableName,
        value,
      });
      return;
    }
    const encodedName = encodeURIComponent(variableName);
    await requestGitHubJson(this.#config, "PATCH", `${this.#collectionPath}/${encodedName}`, {
      name: variableName,
      value,
    });
  }
}
