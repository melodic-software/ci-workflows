import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import {
  RESEND,
  rateLimitLatch,
  refusedForLimit,
  SERVER_RETRY_BUDGET_MS,
} from "./rate-guard.mjs";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const RESEND_ONCE = Symbol("resend a write once");
const WRITE_RETRY_DELAY_MS = 3000;
const SERVER_RETRY_DELAYS_MS = [2000, 4000];
export const ATTEMPT_TIMEOUT_MS = 20_000;

export const graphqlQuery = (url, init) => {
  if (!String(url).endsWith("/graphql") || typeof init.body !== "string") {
    return false;
  }
  try {
    const request = JSON.parse(init.body);
    const query = request?.query;
    return (
      typeof query === "string" &&
      request.operationName === undefined &&
      /^(query\b|\{)/.test(query.replace(/#[^\n]*/g, "").trim()) &&
      !/\b(mutation|subscription)\b/.test(query)
    );
  } catch {
    return false;
  }
};

export const networkFailure = (error) =>
  error?.name === "TimeoutError" ||
  error?.name === "AbortError" ||
  (error?.name === "TypeError" && error.message === "fetch failed") ||
  typeof error?.cause?.code === "string";

export const isFault = (error) =>
  (error?.name === "GitHubError" &&
    (error.status >= 500 || error.status === 429)) ||
  error?.name === "RateLimitStop" ||
  networkFailure(error);

export const errorLabel = (error) =>
  [
    error?.name ?? "Error",
    typeof error?.cause?.code === "string" ? error.cause.code : null,
  ]
    .filter(Boolean)
    .join(" ");

export async function brokenBody(response) {
  if (response.status !== 200) return false;
  const text = await response.clone().text();
  if (text === "") return true;
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

export function retryServerErrors(fetchImpl, options = {}) {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const log = options.log ?? ((line) => console.log(line));
  const now = options.now ?? (() => Date.now());
  const attemptTimeoutMs = options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const latch = options.latch ?? rateLimitLatch;
  const resendLimited = options.resendLimited ?? false;
  const floorGraceMs = options.floorGraceMs ?? 0;
  fetchImpl = latch.guard(fetchImpl, { sleep, floorGraceMs });
  let spent = 0;
  return async function send(url, init = {}) {
    const method = init.method ?? "GET";
    const idempotent =
      method === "GET" || (method === "POST" && graphqlQuery(url, init));
    for (let attempt = 0; ; attempt += 1) {
      await latch.waitOut(url, method, sleep);
      const timeout = idempotent
        ? AbortSignal.timeout(attemptTimeoutMs)
        : undefined;
      const signal =
        timeout && init.signal
          ? AbortSignal.any([init.signal, timeout])
          : (timeout ?? init.signal);
      const started = now();
      const resend =
        resendLimited &&
        idempotent &&
        SERVER_RETRY_DELAYS_MS[attempt] !== undefined &&
        spent <= SERVER_RETRY_BUDGET_MS;
      let response;
      let error;
      let broken = false;
      try {
        response = await fetchImpl(url, { ...init, signal, [RESEND]: resend });
        broken = idempotent && (await brokenBody(response));
      } catch (thrown) {
        error = thrown;
      }
      const limited =
        resend &&
        error === undefined &&
        latch.waits(url) &&
        (await refusedForLimit(response));
      const failed =
        error !== undefined
          ? networkFailure(error) && !init.signal?.aborted
          : response.status >= 500 || broken || limited;
      spent += failed && !limited ? now() - started : 0;
      const delay = SERVER_RETRY_DELAYS_MS[attempt];
      const wait =
        delay === undefined || limited ? 0 : Math.round(random() * delay);
      if (
        failed &&
        !idempotent &&
        init[RESEND_ONCE] === true &&
        attempt === 0
      ) {
        await response?.body?.cancel().catch(() => {});
        const what =
          error !== undefined
            ? `failed (${errorLabel(error)})`
            : `answered ${response.status}`;
        log(
          `::warning::${method} ${url} ${what}; sending again in ${WRITE_RETRY_DELAY_MS} ms`,
        );
        await sleep(WRITE_RETRY_DELAY_MS);
        continue;
      }
      if (
        !failed ||
        !idempotent ||
        delay === undefined ||
        spent + wait > SERVER_RETRY_BUDGET_MS
      ) {
        if (error !== undefined) throw error;
        return response;
      }
      await response?.body?.cancel().catch(() => {});
      if (limited) continue;
      const what =
        error !== undefined
          ? `failed (${errorLabel(error)})`
          : broken
            ? `answered ${response.status} with an empty or unparsable body`
            : `answered ${response.status}`;
      log(
        `::warning::${method} ${url} ${what}; retrying in ${wait} ms (attempt ${attempt + 1})`,
      );
      spent += wait;
      await sleep(wait);
    }
  };
}

export function readStore(dir = "") {
  const kept = new Map();
  const file = (key) => join(dir, `${key}.json`);
  return {
    get(key, url) {
      if (!kept.has(key) && dir) {
        try {
          const entry = JSON.parse(readFileSync(file(key), "utf8"));
          new Headers(entry.headers);
          if (
            entry.url === url &&
            typeof entry.etag === "string" &&
            typeof entry.body === "string"
          ) {
            kept.set(key, entry);
          }
        } catch {}
      }
      return kept.get(key);
    },
    set(key, entry) {
      kept.set(key, entry);
      if (dir) {
        try {
          mkdirSync(dir, { recursive: true });
          const temp = `${file(key)}.${process.pid}.tmp`;
          writeFileSync(temp, JSON.stringify(entry), { mode: 0o600 });
          renameSync(temp, file(key));
        } catch {}
      }
    },
  };
}

const headerOf = (headers, name) =>
  typeof headers?.get === "function"
    ? (headers.get(name) ?? undefined)
    : Object.entries(headers ?? {}).find(
        ([key]) => key.toLowerCase() === name,
      )?.[1];

const withHeader = (headers, name, value) => {
  if (typeof headers?.get !== "function") {
    return { ...headers, [name]: value };
  }
  const next = new Headers(headers);
  next.set(name, value);
  return next;
};

export function conditionalReads(send, store = readStore()) {
  return async function read(url, init = {}) {
    const key =
      (init.method ?? "GET") === "GET" &&
      headerOf(init.headers, "if-none-match") === undefined
        ? createHash("sha256")
            .update(
              `${headerOf(init.headers, "authorization") ?? ""}\n${headerOf(init.headers, "accept") ?? ""}\n${url}`,
            )
            .digest("hex")
        : null;
    const kept = key === null ? undefined : store.get(key, String(url));
    const response = await send(
      url,
      kept === undefined
        ? init
        : {
            ...init,
            headers: withHeader(init.headers, "If-None-Match", kept.etag),
          },
    );
    if (kept !== undefined && response.status === 304) {
      const headers = new Headers(kept.headers);
      response.headers?.forEach?.((value, name) => {
        if (name.startsWith("x-ratelimit-")) {
          headers.set(name, value);
        }
      });
      return new Response(kept.body, { status: 200, headers });
    }
    const etag = response.headers?.get?.("etag");
    if (
      key !== null &&
      etag &&
      response.status === 200 &&
      !(await brokenBody(response))
    ) {
      store.set(key, {
        url: String(url),
        etag,
        body: await response.clone().text(),
        headers: [...response.headers],
      });
    }
    return response;
  };
}
