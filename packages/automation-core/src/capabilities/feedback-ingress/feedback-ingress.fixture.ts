import { TEXT_NAMES } from "../../shared/text-rules/text-rules.fixture.ts";
import { type FeedbackIngressAuditEvent, GitHubIssueSink, signHmacInviteToken } from "./index.ts";

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64");
const VALID_JPG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

function createMemoryKv() {
  const store = new Map<string, { value: string | Uint8Array | ArrayBuffer; metadata?: unknown }>();
  return {
    store,
    async get(key: string): Promise<string | null> {
      const entry = store.get(key);
      return typeof entry?.value === "string" ? entry.value : null;
    },
    async put(
      key: string,
      value: string | ArrayBuffer | Uint8Array,
      options?: { readonly metadata?: Readonly<Record<string, string | number>> | undefined },
    ): Promise<void> {
      store.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

function createMemoryFs() {
  const dirs = new Set<string>();
  const appended = new Map<string, string>();
  const files = new Map<string, Uint8Array>();
  return {
    dirs,
    appended,
    files,
    async mkdir(dirPath: string): Promise<void> {
      dirs.add(dirPath);
    },
    async appendFile(filePath: string, content: string): Promise<void> {
      appended.set(filePath, (appended.get(filePath) ?? "") + content);
    },
    async writeFile(filePath: string, data: Uint8Array): Promise<void> {
      files.set(filePath, data);
    },
  };
}

async function createHandlerFixture() {
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const ghCalls: Array<{ readonly url: string; readonly method: string; readonly body: unknown }> =
    [];
  const mockGhFetch = async (url: string, init?: RequestInit) => {
    ghCalls.push({
      url,
      method: init?.method ?? "GET",
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    if (url.includes("/contents/")) {
      return new Response(
        JSON.stringify({ content: { html_url: "https://github.com/acme/demo/blob/main/att.png" } }),
        { status: 201 },
      );
    }
    return new Response(
      JSON.stringify({ id: 101, html_url: "https://github.com/acme/demo/issues/101" }),
      { status: 201 },
    );
  };

  const ghSink = new GitHubIssueSink({
    readIssueRules: async () => TEXT_NAMES.issue,
    repository: "acme/demo",
    token: "ghs_test",
    defaultLabels: ["feedback", "agent-ready", "run:implement"],
    fetchImpl: mockGhFetch,
  });

  const secret = "handler-test-hmac-secret-at-least-32-chars";
  const inviteToken = await signHmacInviteToken(
    { sub: "reviewer-1", exp: nowSec + 600, repo: "acme/demo", scope: "feedback" },
    secret,
  );
  const auditEvents: FeedbackIngressAuditEvent[] = [];
  return { nowMs, nowSec, ghCalls, mockGhFetch, ghSink, secret, inviteToken, auditEvents };
}

export { createHandlerFixture, createMemoryFs, createMemoryKv, VALID_JPG_BASE64, VALID_PNG_BASE64 };
