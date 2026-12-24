import { type GitHubClientConfig, requestGitHubJson } from "./github-client.ts";
import { assertSpilloverOnlyPatches } from "./policy.ts";
import {
  ACTIVE_TIER_VARIABLE,
  type RoleVariablePatch,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
} from "./types.ts";

export const CANARY_VARIABLES = [...SPILLOVER_ROLE_VARIABLES, ACTIVE_TIER_VARIABLE] as const;

export interface RunnerVariableState {
  readonly activeTierId?: string;
  readonly activeTierSince?: Date;
  readonly roleValues: Partial<Record<SpilloverRoleVariable, string>>;
}

export interface VariableStore {
  readonly scope: "organization" | "repository";
  readonly targetLabel: string;
  readRunnerState(): Promise<RunnerVariableState>;
  applySpilloverPatches(patches: readonly RoleVariablePatch[], nextTierId: string): Promise<number>;
  cleanupCanaryVariables?(): Promise<readonly string[]>;
}

interface VariableResponse {
  readonly name?: string;
  readonly value?: string;
  readonly updated_at?: string;
}

interface StoredVariable {
  readonly value: string;
  readonly updatedAt: Date;
}

export interface ParsedTargetRepository {
  readonly owner: string;
  readonly repo: string;
}

const HTTP_NOT_FOUND = 404;

export function parseTargetRepository(
  organization: string | undefined,
  targetRepo: string,
): ParsedTargetRepository {
  const trimmed = targetRepo.trim();
  if (trimmed.length === 0) {
    throw new Error("target-repo must be a non-empty repository name");
  }
  const parts = trimmed.split("/");
  if (parts.length === 1) {
    const owner = organization?.trim() ?? "";
    const repo = parts[0]?.trim() ?? "";
    if (owner.length === 0 || repo.length === 0) {
      throw new Error(
        `target-repo '${targetRepo}' requires organization when not specified as owner/repo`,
      );
    }
    return { owner, repo };
  }
  if (parts.length === 2) {
    const owner = parts[0]?.trim() ?? "";
    const repo = parts[1]?.trim() ?? "";
    if (owner.length === 0 || repo.length === 0) {
      throw new Error(`Invalid target-repo '${targetRepo}'; expected repo or owner/repo`);
    }
    return { owner, repo };
  }
  throw new Error(`Invalid target-repo '${targetRepo}'; expected repo or owner/repo`);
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
  const { value, updated_at } = response.data as VariableResponse;
  return typeof value === "string" ? { value, updatedAt: new Date(updated_at ?? "") } : undefined;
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
  const activeTier = await readVariableAtPath(config, collectionPath, ACTIVE_TIER_VARIABLE);
  if (activeTier === undefined) {
    return { roleValues };
  }
  if (Number.isNaN(activeTier.updatedAt.getTime())) {
    throw new Error(`${ACTIVE_TIER_VARIABLE} has no readable updated_at`);
  }
  return {
    activeTierId: activeTier.value,
    activeTierSince: activeTier.updatedAt,
    roleValues,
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
  ): Promise<number> {
    assertSpilloverOnlyPatches(patches);
    for (const patch of patches) {
      await this.#writeOrgVariable(patch.variable, patch.nextValue);
    }
    await this.#writeOrgVariable(ACTIVE_TIER_VARIABLE, nextTierId);
    return patches.length;
  }

  async #writeOrgVariable(variableName: string, value: string): Promise<void> {
    const existing = await readVariableAtPath(this.#config, this.#collectionPath, variableName);
    if (existing === undefined) {
      await requestGitHubJson(this.#config, "POST", this.#collectionPath, {
        name: variableName,
        value,
        visibility: "all",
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

export class RepoVariableStore implements VariableStore {
  readonly scope = "repository" as const;
  readonly targetLabel: string;
  readonly #config: GitHubClientConfig;
  readonly #collectionPath: string;

  constructor(owner: string, repo: string, config: GitHubClientConfig) {
    this.targetLabel = `${owner}/${repo}`;
    this.#config = config;
    this.#collectionPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables`;
  }

  async readRunnerState(): Promise<RunnerVariableState> {
    return readStateAtPath(this.#config, this.#collectionPath);
  }

  async applySpilloverPatches(
    patches: readonly RoleVariablePatch[],
    nextTierId: string,
  ): Promise<number> {
    assertSpilloverOnlyPatches(patches);
    for (const patch of patches) {
      await this.#writeRepoVariable(patch.variable, patch.nextValue);
    }
    await this.#writeRepoVariable(ACTIVE_TIER_VARIABLE, nextTierId);
    return patches.length;
  }

  async cleanupCanaryVariables(): Promise<readonly string[]> {
    const deleted: string[] = [];
    for (const variableName of CANARY_VARIABLES) {
      const encodedName = encodeURIComponent(variableName);
      const response = await requestGitHubJson(
        this.#config,
        "DELETE",
        `${this.#collectionPath}/${encodedName}`,
      );
      if (response.status !== HTTP_NOT_FOUND) {
        deleted.push(variableName);
      }
    }
    return Object.freeze(deleted);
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
