import { isPlainObject } from "#automation-core/types";

import {
  aggregatePrivateActionsBilling,
  roundCurrency,
  UnresolvedRepositoryVisibilityError,
} from "./billing.ts";
import {
  type GitHubClientConfig,
  listOrgRepositoryVisibility,
  requestGitHubJson,
} from "./github-client.ts";
import type { BillingSnapshot, FailoverPolicy, OverflowBillingSnapshot } from "./types.ts";

const ACTIONS_PRODUCT_QUERY = "actions";
const DEFAULT_UBICLOUD_API_BASE_URL = "https://api.ubicloud.com";
const UBICLOUD_ADAPTER_ID = "ubicloud-invoice";
const NUMERIC_CURRENCY_PATTERN = /^\$?\s*(\d+(?:\.\d+)?)$/u;
const INVOICE_AMOUNT_FIELDS = ["net_amount", "total_amount", "amount"] as const;

export interface PrimaryBudgetMeter {
  readPrimaryBilling(policy: FailoverPolicy, utcNow: Date): Promise<BillingSnapshot>;
}

export interface OverflowBudgetMeter {
  readonly adapterId: string;
  readOverflowBilling(utcNow: Date): Promise<OverflowBillingSnapshot>;
}

export interface GitHubBillingMeterConfig {
  readonly token?: string | undefined;
  readonly billingToken?: string | undefined;
  readonly enterprise?: string | undefined;
  readonly organization?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly repositoryVisibilityByName?: Readonly<Record<string, string>> | undefined;
}

export interface UbicloudInvoiceMeterConfig {
  readonly token?: string | undefined;
  readonly projectId?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

function classifyBillingFetchError(error: unknown): {
  readonly errorCode: string;
  readonly errorMessage: string;
} {
  if (error instanceof UnresolvedRepositoryVisibilityError) {
    return {
      errorCode: "unknown-repository-visibility",
      errorMessage: error.message,
    };
  }
  const status =
    typeof (error as { status?: unknown })?.status === "number"
      ? `http-${String((error as { status: number }).status)}`
      : "billing-fetch-error";
  const message = error instanceof Error ? error.message : String(error);
  return { errorCode: status, errorMessage: message };
}

function parseNonNegativeCurrencyField(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? roundCurrency(value) : undefined;
  }
  if (typeof value === "string") {
    const match = NUMERIC_CURRENCY_PATTERN.exec(value.trim());
    if (match?.[1] === undefined) {
      return undefined;
    }
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed >= 0 ? roundCurrency(parsed) : undefined;
  }
  return undefined;
}

export function parseUbicloudInvoiceSpend(payload: unknown): number {
  if (!isPlainObject(payload)) {
    throw new Error("Ubicloud invoice payload must be a JSON object");
  }
  const candidate = isPlainObject(payload.invoice) ? payload.invoice : payload;
  for (const field of INVOICE_AMOUNT_FIELDS) {
    if (!Object.hasOwn(candidate, field)) {
      continue;
    }
    const parsed = parseNonNegativeCurrencyField(candidate[field]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  throw new Error(
    `Ubicloud invoice payload missing a valid non-negative amount field (${INVOICE_AMOUNT_FIELDS.join(", ")})`,
  );
}

export class GitHubBillingMeter implements PrimaryBudgetMeter {
  readonly #config: GitHubBillingMeterConfig;

  constructor(config: GitHubBillingMeterConfig) {
    this.#config = config;
  }

  async readPrimaryBilling(policy: FailoverPolicy, utcNow: Date): Promise<BillingSnapshot> {
    const billingAuthToken = this.#config.billingToken ?? this.#config.token;
    const enterprise = this.#config.enterprise?.trim() ?? "";
    const organization = this.#config.organization?.trim() ?? "";

    if (!billingAuthToken || (enterprise.length === 0 && organization.length === 0)) {
      return {
        ok: false,
        errorCode: "missing-billing-credentials",
        errorMessage:
          "Billing token and either enterprise slug or organization name are required when simulated-spend is unset.",
      };
    }

    const billingClientConfig: GitHubClientConfig = {
      token: billingAuthToken,
      apiBaseUrl: this.#config.apiBaseUrl,
      fetchImpl: this.#config.fetchImpl,
    };

    try {
      const year = utcNow.getUTCFullYear();
      const month = utcNow.getUTCMonth() + 1;
      const query = `year=${year}&month=${month}&product=${ACTIONS_PRODUCT_QUERY}`;
      const usagePath =
        enterprise.length > 0
          ? `/enterprises/${encodeURIComponent(enterprise)}/settings/billing/usage?${query}`
          : `/orgs/${encodeURIComponent(organization)}/settings/billing/usage?${query}`;
      const response = await requestGitHubJson(billingClientConfig, "GET", usagePath);
      const repositoryVisibilityByName = await this.#resolveVisibilityLookup(organization);
      const summary = aggregatePrivateActionsBilling(response.data, {
        policy,
        utcNow,
        repositoryVisibilityByName,
      });
      return { ok: true, summary };
    } catch (error) {
      const classified = classifyBillingFetchError(error);
      return { ok: false, ...classified };
    }
  }

  async #resolveVisibilityLookup(
    organization: string,
  ): Promise<Readonly<Record<string, string>> | undefined> {
    if (this.#config.repositoryVisibilityByName !== undefined) {
      return this.#config.repositoryVisibilityByName;
    }
    if (organization.length === 0) {
      return undefined;
    }
    const orgToken = this.#config.token ?? this.#config.billingToken;
    if (!orgToken) {
      return undefined;
    }
    return listOrgRepositoryVisibility(
      {
        token: orgToken,
        apiBaseUrl: this.#config.apiBaseUrl,
        fetchImpl: this.#config.fetchImpl,
      },
      organization,
    );
  }
}

export class UbicloudInvoiceMeter implements OverflowBudgetMeter {
  readonly adapterId = UBICLOUD_ADAPTER_ID;
  readonly #config: UbicloudInvoiceMeterConfig;

  constructor(config: UbicloudInvoiceMeterConfig) {
    this.#config = config;
  }

  async readOverflowBilling(_utcNow: Date): Promise<OverflowBillingSnapshot> {
    const token = this.#config.token?.trim() ?? "";
    const projectId = this.#config.projectId?.trim() ?? "";
    if (token.length === 0 || projectId.length === 0) {
      return {
        ok: true,
        configured: false,
        spendUsd: null,
        source: this.adapterId,
      };
    }

    const fetcher = this.#config.fetchImpl ?? fetch;
    const baseUrl = (this.#config.apiBaseUrl ?? DEFAULT_UBICLOUD_API_BASE_URL).replace(/\/+$/u, "");
    const url = `${baseUrl}/project/${encodeURIComponent(projectId)}/invoice/current`;

    try {
      const response = await fetcher(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        return {
          ok: false,
          errorCode: `http-${response.status}`,
          errorMessage: `GET /project/${projectId}/invoice/current failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
        };
      }
      const payload = await response.json();
      const spendUsd = parseUbicloudInvoiceSpend(payload);
      return {
        ok: true,
        configured: true,
        spendUsd,
        source: this.adapterId,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        errorCode: "overflow-meter-error",
        errorMessage: message,
      };
    }
  }
}
