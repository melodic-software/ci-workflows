import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as fc from "fast-check";

import { TEXT_NAMES } from "../../shared/text-rules/text-rules.fixture.ts";
import { createMemoryKv, VALID_PNG_BASE64 } from "./feedback-ingress.fixture.ts";
import {
  CloudflareKvAttachmentStore,
  createFeedbackIngressHandler,
  createMemoryRateLimiter,
  type FeedbackSink,
  GitHubIssueSink,
  LocalJsonlSink,
  signHmacInviteToken,
} from "./index.ts";

const NOW_MS = 1_800_000_000_000;
const SECRET = "repeat-test-hmac-secret-at-least-32-chars";
const PEOPLE = ["reviewer-1", "reviewer-2"] as const;
type Person = (typeof PEOPLE)[number];

const TOKENS = new Map(
  await Promise.all(
    PEOPLE.map(async (sub) => {
      const claims = { sub, exp: NOW_MS / 1000 + 600, repo: "acme/demo", scope: "feedback" };
      return [sub, await signHmacInviteToken(claims, SECRET)] as const;
    }),
  ),
);

interface Entry {
  readonly body: string;
  readonly html_url: string;
  readonly user: { readonly type: string };
}

type Outcome = "answered" | "stored without an answer" | "refused";

function createGitHub(othersInEachList = 0) {
  const lists = new Map<string, Entry[]>();
  const listAt = (path: string): Entry[] => {
    const known = lists.get(path);
    if (known) return known;
    const list = Array.from({ length: othersInEachList }, (_, n) => ({
      body: `Another comment ${n}`,
      html_url: "",
      user: { type: "User" },
    }));
    lists.set(path, list);
    return list;
  };
  const github = {
    outcome: "answered" as Outcome,
    author: "Bot",
    canList: true,
    showsEntries: true,
    requests: [] as string[],
    entries: () => [...lists.values()].flat().filter((one) => one.html_url !== ""),
    fetchImpl: async (address: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(address);
      github.requests.push(`${init?.method} ${url.pathname}${url.search}`);
      const list = listAt(url.pathname);
      if (init?.method === "GET") {
        if (!github.canList) return new Response("{}", { status: 503 });
        const size = Number(url.searchParams.get("per_page"));
        const from = (Number(url.searchParams.get("page")) - 1) * size;
        if (!github.showsEntries) return Response.json([]);
        return Response.json(list.slice(from, from + size));
      }
      if (github.outcome === "refused") return new Response("{}", { status: 500 });
      const { body } = JSON.parse(String(init?.body)) as { readonly body: string };
      const entry = {
        body,
        html_url: `https://github.example/${list.length}`,
        user: { type: github.author },
      };
      list.push(entry);
      if (github.outcome === "stored without an answer") throw new Error("connection lost");
      return Response.json(entry, { status: 201 });
    },
  };
  return github;
}

function createService(github: ReturnType<typeof createGitHub>) {
  const kv = createMemoryKv();
  let count = 0;
  const handler = createFeedbackIngressHandler({
    repository: "acme/demo",
    allowedOrigins: ["https://demo.example"],
    allowedTargetNumbers: [7],
    sink: new GitHubIssueSink({
      readIssueRules: async () => TEXT_NAMES.issue,
      repository: "acme/demo",
      token: "ghs_test",
      fetchImpl: github.fetchImpl,
    }),
    attachmentStore: new CloudflareKvAttachmentStore({ kv }),
    hmacInvite: { secret: SECRET },
    rateLimiter: createMemoryRateLimiter({ maxRequests: 1_000 }),
    now: () => NOW_MS,
    createId: () => `own-${++count}`,
  });
  const send = async (person: Person, submission: Readonly<Record<string, unknown>>) => {
    const response = await handler(
      new Request("https://ingress.example/v1/intake", {
        method: "POST",
        headers: { "x-feedback-token": TOKENS.get(person) ?? "" },
        body: JSON.stringify({
          message: "The door stays open",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
          ...submission,
        }),
      }),
    );
    return { status: response.status, answer: await response.json() };
  };
  return { kv, send };
}

interface Send {
  readonly person: Person;
  readonly id: string;
  readonly targetNumber: number | undefined;
  readonly outcome: Outcome;
}

const anySend: fc.Arbitrary<Send> = fc.record({
  person: fc.constantFrom(...PEOPLE),
  id: fc.constantFrom("a", "b"),
  targetNumber: fc.constantFrom(7, undefined),
  outcome: fc.constantFrom<Outcome>("answered", "stored without an answer", "refused"),
});

const pictureOf = (entry: Entry): string => /key: `([^`]+)`/u.exec(entry.body)?.[1] ?? "";

async function sendAll(sends: readonly Send[], othersInEachList: number) {
  const github = createGitHub(othersInEachList);
  const { kv, send } = createService(github);
  const stored = new Set<string>();
  const answers = new Set<string>();
  for (const { person, id, targetNumber, outcome } of sends) {
    const key = JSON.stringify([person, id, targetNumber]);
    const isAnswered = stored.has(key) || outcome === "answered";
    github.outcome = outcome;
    const { status, answer } = await send(person, { id, targetNumber });
    assert.equal(status, isAnswered ? 201 : 502);
    if (isAnswered) answers.add(key + JSON.stringify(answer));
    if (outcome !== "refused") stored.add(key);
  }
  return { kv, entries: github.entries(), stored, answers };
}

describe("a repeated id", () => {
  it("counts once for each person and target, whatever GitHub answered before", async () => {
    const anyOrder = fc.array(anySend, { maxLength: 12 });
    const property = fc.asyncProperty(
      anyOrder,
      fc.constantFrom(0, 99, 100),
      async (sends, others) => {
        const { kv, entries, stored, answers } = await sendAll(sends, others);
        assert.equal(entries.length, stored.size);
        assert.ok(answers.size <= stored.size, "a repeated id got another answer");
        const pictures = new Set(entries.map(pictureOf));
        assert.equal(pictures.size, entries.length, "two entries share a picture");
        assert.ok([...pictures].every((key) => kv.store.has(key)));
      },
    );
    await fc.assert(property);
  });

  it("is looked for in open and closed feedback issues of the last 30 days", async () => {
    const github = createGitHub();
    const { send } = createService(github);
    await send("reviewer-1", { id: "a" });
    assert.equal(
      github.requests[0],
      "GET /repos/acme/demo/issues?per_page=100&page=1&since=2026-12-16T08:00:00.000Z&state=all&labels=feedback",
    );
  });

  it("stores nothing while GitHub cannot say whether the id is known", async () => {
    const github = createGitHub();
    const { kv, send } = createService(github);
    github.canList = false;
    assert.equal((await send("reviewer-1", { id: "a" })).status, 502);
    assert.equal(github.entries().length, 0);
    assert.equal(kv.store.size, 0);
  });

  it("keeps the pictures of its entry when a second try misses that entry and fails", async () => {
    const github = createGitHub();
    const { kv, send } = createService(github);
    const picture = { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 };
    const submission = { id: "a", attachments: [picture, picture] };
    await send("reviewer-1", submission);
    const before = [...kv.store.keys()];
    github.showsEntries = false;
    const { put } = kv;
    kv.put = async (key, ...rest) => {
      if (key === before[1]) throw new Error("KV is not available");
      await put(key, ...rest);
    };
    assert.equal((await send("reviewer-1", submission)).status, 502);
    assert.deepEqual([...kv.store.keys()], before);
  });

  it("is stored again when only a person wrote its marker", async () => {
    const github = createGitHub();
    const { send } = createService(github);
    github.author = "User";
    await send("reviewer-1", { id: "a" });
    github.author = "Bot";
    await send("reviewer-1", { id: "a" });
    await send("reviewer-1", { id: "a" });
    assert.deepEqual(
      github.entries().map(({ user }) => user.type),
      ["User", "Bot"],
    );
  });

  it("is not looked for when the request has none", async () => {
    const github = createGitHub();
    const { send } = createService(github);
    await send("reviewer-1", { targetNumber: 7 });
    await send("reviewer-1", { targetNumber: 7 });
    const post = "POST /repos/acme/demo/issues/7/comments";
    assert.deepEqual(github.requests, [post, post]);
  });

  it("is refused when it is not a text", async () => {
    const { send } = createService(createGitHub());
    for (const id of ["", 7, null]) {
      const { status, answer } = await send("reviewer-1", { id });
      assert.equal(status, 400);
      assert.deepEqual(answer, { ok: false, errors: ["id must be a non-empty string"] });
    }
  });

  it("is found in the local file", async () => {
    let content = "";
    const sink: FeedbackSink = new LocalJsonlSink({
      baseDir: "/feedback",
      fs: {
        mkdir: async () => {},
        appendFile: async (_, line) => {
          content += line;
        },
        writeFile: async () => {},
        readFile: async () => (content === "" ? null : new TextEncoder().encode(content)),
      },
    });
    const record = { id: "a" } as Parameters<FeedbackSink["find"]>[0];
    assert.equal(await sink.find(record), null);
    const first = await sink.persist(record);
    assert.deepEqual(await sink.find(record), first);
    assert.equal(await sink.find({ ...record, id: "b" }), null);
  });
});
