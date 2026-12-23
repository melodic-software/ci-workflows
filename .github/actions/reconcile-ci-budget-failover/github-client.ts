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
const MAX_REPO_PAGES = 50;
const NEXT_LINK_PATTERN = /<([^>]+)>;\s*rel="next"/u;

export interface GitHubClientConfig {
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface OrgRunnerState {
  readonly activeTierId?: string;
  readonly activeTierSince?: Date;
  readonly roleValues: Partial<Record<SpilloverRoleVariable, string>>;
}

export interface GitHubBudgetClient {
  fetchEnterpriseActionsUsage(
    enterprise: string,
    utcNow: Date,
  ): Promise<unknown>;
  listOrgRepositoryVisibility(
    organization: string,
  ): Promise<Readonly<Record<string, string>>>;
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
  readonly updated_at?: string;
}

interface OrgVariable {
  readonly value: string;
  readonly updatedAt: Date;
}

interface OrgRepositoryResponse {
  readonly name?: string;
  readonly full_name?: string;
  readonly private?: boolean;
  readonly visibility?: string;
}

interface JsonResponseResult {
  readonly status: number;
  readonly data: unknown;
  readonly nextUrl: string | undefined;
}

function parseNextLinkHeader(linkHeader: string | null): string | undefined {
  if (linkHeader === null || linkHeader.trim().length === 0) {
    return undefined;
  }
  const match = NEXT_LINK_PATTERN.exec(linkHeader);
  return match?.[1];
}

function buildRequestUrl(baseUrl: string, pathOrUrl: string): string {
  if (pathOrUrl.startsWith("https://") || pathOrUrl.startsWith("http://")) {
    return pathOrUrl;
  }
  return `${baseUrl}${pathOrUrl}`;
}

async function requestJson(
  config: GitHubClientConfig,
  method: string,
  pathOrUrl: string,
  body?: unknown,
): Promise<JsonResponseResult> {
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
  const response = await fetcher(buildRequestUrl(baseUrl, pathOrUrl), init);
  if (response.status === HTTP_NOT_FOUND && method === "GET") {
    return { status: response.status, data: null, nextUrl: undefined };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw Object.assign(
      new Error(
        `${method} ${pathOrUrl.split("?")[0]} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      ),
      { status: response.status },
    );
  }
  if (response.status === HTTP_NO_CONTENT) {
    return { status: response.status, data: null, nextUrl: undefined };
  }
  return {
    status: response.status,
    data: await response.json(),
    nextUrl: parseNextLinkHeader(response.headers.get("link")),
  };
}

function recordRepositoryVisibility(
  map: Record<string, string>,
  repo: OrgRepositoryResponse,
): void {
  const visibility =
    typeof repo.visibility === "string" && repo.visibility.trim().length > 0
      ? repo.visibility.trim().toLowerCase()
      : repo.private
        ? "private"
        : "public";
  if (typeof repo.name === "string" && repo.name.trim().length > 0) {
    map[repo.name.trim()] = visibility;
  }
  if (typeof repo.full_name === "string" && repo.full_name.trim().length > 0) {
    map[repo.full_name.trim()] = visibility;
  }
}

async function readOrgVariable(
  config: GitHubClientConfig,
  organization: string,
  variableName: string,
): Promise<OrgVariable | undefined> {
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
  const { value, updated_at } = response.data as VariableResponse;
  return typeof value === "string"
    ? { value, updatedAt: new Date(updated_at ?? "") }
    : undefined;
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

    async listOrgRepositoryVisibility(
      organization: string,
    ): Promise<Readonly<Record<string, string>>> {
      const encodedOrg = encodeURIComponent(organization);
      const visibilityMap: Record<string, string> = {};
      let nextPath: string | undefined =
        `/orgs/${encodedOrg}/repos?per_page=100&type=all`;

      for (
        let page = 0;
        page < MAX_REPO_PAGES && nextPath !== undefined;
        page += 1
      ) {
        const response = await requestJson(config, "GET", nextPath);
        if (!Array.isArray(response.data)) {
          throw new Error(
            `GET /orgs/${organization}/repos returned non-array payload`,
          );
        }
        for (const repo of response.data as OrgRepositoryResponse[]) {
          recordRepositoryVisibility(visibilityMap, repo);
        }
        nextPath = response.nextUrl;
      }

      if (nextPath !== undefined) {
        throw new Error(
          `GET /orgs/${organization}/repos exceeded ${MAX_REPO_PAGES} pages`,
        );
      }
      return Object.freeze(visibilityMap);
    },

    async readOrgRunnerState(organization: string): Promise<OrgRunnerState> {
      const roleValues: Partial<Record<SpilloverRoleVariable, string>> = {};
      for (const variableName of SPILLOVER_ROLE_VARIABLES) {
        const role = await readOrgVariable(config, organization, variableName);
        if (role !== undefined) {
          roleValues[variableName] = role.value;
        }
      }
      const activeTier = await readOrgVariable(
        config,
        organization,
        ACTIVE_TIER_VARIABLE,
      );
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
