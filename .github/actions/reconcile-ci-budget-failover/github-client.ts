import { assertSpilloverOnlyPatches } from "./policy.ts";
import {
  ACTIVE_TIER_VARIABLE,
  type PlannedWorkflowDispatch,
  type RoleVariablePatch,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
} from "./types.ts";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const ACTIONS_PRODUCT_QUERY = "actions";
const HTTP_NOT_FOUND = 404;
const HTTP_NO_CONTENT = 204;

export interface GitHubClientConfig {
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface OrgRunnerState {
  readonly activeTierId?: string;
  readonly roleValues: Partial<Record<SpilloverRoleVariable, string>>;
}

export interface GitHubBudgetClient {
  fetchEnterpriseActionsUsage(
    enterprise: string,
    utcNow: Date,
  ): Promise<unknown>;
  readOrgRunnerState(organization: string): Promise<OrgRunnerState>;
  applySpilloverPatches(
    organization: string,
    patches: readonly RoleVariablePatch[],
    nextTierId: string,
  ): Promise<number>;
  dispatchFreshWorkflow(dispatch: PlannedWorkflowDispatch): Promise<void>;
}

interface VariableResponse {
  readonly name?: string;
  readonly value?: string;
}

async function requestJson(
  config: GitHubClientConfig,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly data: unknown }> {
  const fetcher = config.fetchImpl ?? fetch;
  const baseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(
    /\/+$/u,
    "",
  );
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${config.token}`,
    "x-github-api-version": GITHUB_API_VERSION,
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetcher(`${baseUrl}${apiPath}`, init);
  if (response.status === HTTP_NOT_FOUND && method === "GET") {
    return { status: response.status, data: null };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw Object.assign(
      new Error(
        `${method} ${apiPath.split("?")[0]} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      ),
      { status: response.status },
    );
  }
  if (response.status === HTTP_NO_CONTENT) {
    return { status: response.status, data: null };
  }
  return { status: response.status, data: await response.json() };
}

async function readOrgVariable(
  config: GitHubClientConfig,
  organization: string,
  variableName: string,
): Promise<string | undefined> {
  const encodedOrg = encodeURIComponent(organization);
  const encodedName = encodeURIComponent(variableName);
  const response = await requestJson(
    config,
    "GET",
    `/orgs/${encodedOrg}/actions/variables/${encodedName}`,
  );
  if (response.status === HTTP_NOT_FOUND || response.data === null) {
    return undefined;
  }
  const value = (response.data as VariableResponse).value;
  return typeof value === "string" ? value : undefined;
}

async function writeOrgVariable(
  config: GitHubClientConfig,
  organization: string,
  variableName: string,
  value: string,
): Promise<void> {
  const encodedOrg = encodeURIComponent(organization);
  const encodedName = encodeURIComponent(variableName);
  const existing = await readOrgVariable(config, organization, variableName);
  if (existing === undefined) {
    await requestJson(config, "POST", `/orgs/${encodedOrg}/actions/variables`, {
      name: variableName,
      value,
      visibility: "all",
    });
    return;
  }
  await requestJson(
    config,
    "PATCH",
    `/orgs/${encodedOrg}/actions/variables/${encodedName}`,
    {
      name: variableName,
      value,
    },
  );
}

export function createGitHubBudgetClient(
  config: GitHubClientConfig,
): GitHubBudgetClient {
  return {
    async fetchEnterpriseActionsUsage(
      enterprise: string,
      utcNow: Date,
    ): Promise<unknown> {
      const year = utcNow.getUTCFullYear();
      const month = utcNow.getUTCMonth() + 1;
      const encodedEnt = encodeURIComponent(enterprise);
      const query = `year=${year}&month=${month}&product=${ACTIONS_PRODUCT_QUERY}`;
      const response = await requestJson(
        config,
        "GET",
        `/enterprises/${encodedEnt}/settings/billing/usage?${query}`,
      );
      return response.data;
    },

    async readOrgRunnerState(organization: string): Promise<OrgRunnerState> {
      const roleValues: Partial<Record<SpilloverRoleVariable, string>> = {};
      for (const variableName of SPILLOVER_ROLE_VARIABLES) {
        const value = await readOrgVariable(config, organization, variableName);
        if (value !== undefined) {
          roleValues[variableName] = value;
        }
      }
      const activeTierId = await readOrgVariable(
        config,
        organization,
        ACTIVE_TIER_VARIABLE,
      );
      return activeTierId === undefined
        ? { roleValues }
        : { activeTierId, roleValues };
    },

    async applySpilloverPatches(
      organization: string,
      patches: readonly RoleVariablePatch[],
      nextTierId: string,
    ): Promise<number> {
      assertSpilloverOnlyPatches(patches);
      for (const patch of patches) {
        await writeOrgVariable(
          config,
          organization,
          patch.variable,
          patch.nextValue,
        );
      }
      await writeOrgVariable(
        config,
        organization,
        ACTIVE_TIER_VARIABLE,
        nextTierId,
      );
      return patches.length;
    },

    async dispatchFreshWorkflow(
      dispatch: PlannedWorkflowDispatch,
    ): Promise<void> {
      const workflowId = encodeURIComponent(String(dispatch.workflowId));
      await requestJson(
        config,
        "POST",
        `/repos/${dispatch.repo}/actions/workflows/${workflowId}/dispatches`,
        { ref: dispatch.ref },
      );
    },
  };
}
