import querystring from "node:querystring";

import { collectSecretValues } from "#shared/secrets/index.ts";

import { createLiveLogCollector, type LiveLogCollector } from "../live-log.ts";
import { scrubCredentials } from "../security.ts";
import { resolveMaxOutputBytes } from "../transport.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

const LOGIN = String.raw`([\w.~%+/=-]{1,256}):([\w.~%+/=-]{1,256})`;
const PROXY_LOGINS: readonly RegExp[] = [
  new RegExp(
    String.raw`(?:https?|socks5h?)://${LOGIN}@(?:localhost|127\.0\.0\.1|\[::1\]):\d`,
    "giu",
  ),
  new RegExp(`proxyauth=${LOGIN}`, "gu"),
  /PROXY_(?:USERNAME|PASSWORD)=([\w.~%+/=-]+)/gu,
];
const PROXY_HEADER = /Proxy-Authorization: Basic ([\w+/=-]+)/giu;
const MIN_PROXY_SECRET_CHARS = 16;

function longestFirst(values: Iterable<string>): readonly string[] {
  return Object.freeze([...new Set(values)].sort((left, right) => right.length - left.length));
}

function collectProxySecrets(text: string): readonly string[] {
  const logins = [
    ...PROXY_LOGINS.flatMap((rule) => [...text.matchAll(rule)]).map(([, ...login]) =>
      login.map((value) => querystring.unescape(value)),
    ),
    ...[...text.matchAll(PROXY_HEADER)].map(([, encoded = ""]) =>
      Buffer.from(encoded, "base64").toString("utf8").split(":"),
    ),
  ];
  return logins
    .flatMap((login) => [...login, Buffer.from(login.join(":")).toString("base64")])
    .filter((value) => value.length >= MIN_PROXY_SECRET_CHARS && /\d/u.test(value))
    .flatMap((value) => [value, encodeURIComponent(value)]);
}

function addProxySecrets(ctx: ExecutionContext, text: string): void {
  const found = collectProxySecrets(text);
  if (found.length > 0) ctx.secretsToScrub = longestFirst([...ctx.secretsToScrub, ...found]);
}

function collectAllSecrets(ctx: ExecutionContext): readonly string[] {
  const secretSet = new Set<string>(collectSecretValues(ctx.invocation.credential));
  if (ctx.mcpSecrets !== undefined) {
    for (const val of Object.values(ctx.mcpSecrets)) {
      if (val !== "") secretSet.add(val);
    }
  }
  return longestFirst(secretSet);
}

function attachLiveLogCollector(ctx: ExecutionContext): LiveLogCollector | undefined {
  const parseLine = ctx.driver?.parseLiveLogLine;
  if ((!ctx.liveLog && !ctx.writeLogFile) || parseLine === undefined) return undefined;
  const collector = createLiveLogCollector({
    get secrets() {
      return ctx.secretsToScrub;
    },
    parseLine,
    write: ctx.liveLog ? (ctx.liveLogWriter ?? ((text) => process.stdout.write(text))) : undefined,
  });
  const existingOnLine = ctx.transportRequest.onStdoutLine;
  let bytesLeft = resolveMaxOutputBytes(ctx.transportRequest.maxOutputBytes);
  let logFailed = false;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    onStdoutLine: (line: string) => {
      existingOnLine?.(line);
      bytesLeft -= Buffer.byteLength(line);
      if (bytesLeft < 0 || logFailed) return;
      try {
        addProxySecrets(ctx, line);
        collector.onLine(line);
      } catch {
        logFailed = true;
      }
    },
  });
  return collector;
}

function finalizeScrubbedResponse(
  ctx: ExecutionContext,
  collector: LiveLogCollector | undefined,
): void {
  if (ctx.transportResponse !== undefined) {
    addProxySecrets(ctx, ctx.transportResponse.stdout);
    addProxySecrets(ctx, ctx.transportResponse.stderr);
    if (
      collector !== undefined &&
      !collector.hasSeenLines() &&
      ctx.transportResponse.stdout !== ""
    ) {
      for (const line of ctx.transportResponse.stdout.split(/\r?\n/u)) {
        collector.onLine(line);
      }
    }
    ctx.transportResponse = Object.freeze({
      ...ctx.transportResponse,
      stdout: scrubCredentials(ctx.transportResponse.stdout, ctx.secretsToScrub),
      stderr: scrubCredentials(ctx.transportResponse.stderr, ctx.secretsToScrub),
    });
  }
  if (collector !== undefined) {
    ctx.liveLogLines = collector
      .getLines()
      .map((line) => scrubCredentials(line, ctx.secretsToScrub));
  }
}

export const withSecretScrub: ExecutionMiddleware = async (ctx, next) => {
  ctx.secretsToScrub = collectAllSecrets(ctx);
  const collector = attachLiveLogCollector(ctx);
  collector?.start();
  try {
    await next();
  } finally {
    try {
      finalizeScrubbedResponse(ctx, collector);
    } finally {
      collector?.stop();
    }
  }
};
