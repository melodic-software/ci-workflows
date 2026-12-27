import { setTimeout as delay } from "node:timers/promises";

import { buildGithubApiHeaders } from "#automation-core/code-hosting";

import { classify, intHeader } from "../setup-api-budget/rate-limit-classify.mjs";
import { Incomplete, list, record } from "./safety.ts";

const writeIntervalMs = 1000;
const api = "https://api.github.com";
const pageSize = 100;
const timeoutMs = 20_000;
const remainingHeader = "x-ratelimit-remaining";
const redirectStatus = 302;
const unavailable = [403, 404];
const blobDomains = [
  ".blob.core.windows.net",
  ".actions.githubusercontent.com",
  ".githubusercontent.com",
];

export class BudgetStop extends Error {}
export class Unavailable extends Error {}

export interface Limits {
  floor: number;
  requests: number;
  pages: number;
}

function nextPage(first: URL, link: string) {
  const match = /<([^>]+)>;\s*rel="next"/u.exec(link)?.[1];
  if (!match) {
    if (link.includes('"next"')) throw new Incomplete("invalid-link");
    return;
  }
  const next = new URL(match);
  const canonical = next.pathname
    .replace(/^\/repositories\/\d+\//u, "/repos/id/")
    .replace(/^\/organizations\/\d+\//u, "/orgs/id/");
  const expected = first.pathname
    .replace(/^\/repos\/[^/]+\/[^/]+\//u, "/repos/id/")
    .replace(/^\/orgs\/[^/]+\//u, "/orgs/id/");
  if (next.origin !== api || (next.pathname !== first.pathname && canonical !== expected))
    throw new Incomplete("invalid-link");
  const page = new URL(first);
  for (const key of ["page", "after", "before"]) {
    const value = next.searchParams.get(key);
    if (value) page.searchParams.set(key, value);
  }
  if (page.href === first.href) throw new Incomplete("invalid-link");
  return page;
}

export class GitHub {
  #nextWrite = 0;
  readonly limits: Limits;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  used: number;
  remaining: number | undefined;
  constructor(token: string, limits: Limits, request: typeof fetch, used = 0) {
    this.#token = token;
    this.limits = limits;
    this.#fetch = request;
    this.used = used;
  }
  reserve(count: number) {
    if (this.used + count > this.limits.requests) throw new BudgetStop("request-cap");
    if (this.remaining !== undefined && this.remaining - count < this.limits.floor)
      throw new BudgetStop("quota-floor");
  }

  async #request(path: string, method = "GET", body?: unknown): Promise<Response> {
    this.reserve(1);
    this.used++;
    const url = api + path;
    const response = await this.#fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: buildGithubApiHeaders({ token: this.#token, jsonBody: body !== undefined }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const { headers, status } = response;
    const remaining = intHeader((name: string) => headers.get(name), remainingHeader);
    if (remaining !== null) this.remaining = remaining;
    else if (this.remaining !== undefined) this.remaining--;
    const failure = response.ok || status === redirectStatus ? undefined : await response.text();
    if (classify({ url, status, headers, body: failure }).latched)
      throw new BudgetStop("rate-limited");
    if (unavailable.includes(status)) throw new Unavailable(`http-${status}`);
    if (failure !== undefined) throw new Error("request-failed");
    return response;
  }

  async checkQuota() {
    await this.get("/rate_limit");
    if (this.remaining === undefined) throw new BudgetStop("unknown-quota");
    this.reserve(1);
  }

  async get(path: string): Promise<unknown> {
    return (await this.#request(path)).json();
  }

  async pages(path: string, key?: string): Promise<unknown[]> {
    const first = new URL(api + path);
    first.searchParams.set("per_page", String(pageSize));
    let url = first;
    const items: unknown[] = [];
    for (let page = 0; page < this.limits.pages; page++) {
      const response = await this.#request(url.pathname + url.search);
      const data: unknown = await response.json();
      items.push(...list(key ? record(data)[key] : data));
      const next = nextPage(first, response.headers.get("link") ?? "");
      if (!next) return items;
      url = next;
    }
    throw new Incomplete("page-cap");
  }

  async download(path: string, limit: number) {
    const redirect = await this.#request(path);
    const target = new URL(redirect.headers.get("location") ?? "");
    if (
      redirect.status !== redirectStatus ||
      target.protocol !== "https:" ||
      !blobDomains.some((suffix) => target.hostname.endsWith(suffix))
    )
      throw new Incomplete("artifact-location");
    const blob = await this.#fetch(target, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!blob.ok || !blob.body) throw new Incomplete("artifact-download");
    let size = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of blob.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Incomplete("artifact-size");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async write(method: "POST" | "PATCH", path: string, body: unknown) {
    if (this.remaining === undefined) throw new BudgetStop("unknown-quota");
    const wait = this.#nextWrite - Date.now();
    if (wait > 0) await delay(wait);
    const response = await this.#request(path, method, body);
    this.#nextWrite = Date.now() + writeIntervalMs;
    if (!response.ok) throw new Error("unexpected-redirect");
    await response.body?.cancel();
  }
}
