import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTIONS,
  CLAUDE_CODE,
  COMPONENTS,
  NPM_INSTALL,
  readComponents,
} from "./component-status.mjs";

const pageFor = (components) => ({
  status: { indicator: "critical", description: "Major System Outage" },
  components,
});

const sealed = (page) =>
  Object.defineProperty({ ...page }, "status", {
    enumerable: true,
    get() {
      throw new Error("status.indicator must not be read");
    },
  });

const ALL_OK = {
  [ACTIONS.url]: pageFor([{ name: "Actions", status: "operational", group: false }]),
  [NPM_INSTALL.url]: pageFor([
    { name: "Package installation", status: "operational", group: false },
  ]),
  [CLAUDE_CODE.url]: pageFor([{ name: "Claude Code", status: "operational", group: false }]),
};

async function read(pages, components) {
  const urls = [];
  const verdicts = await readComponents({
    ...(components ? { components } : {}),
    fetchStatus: async (url) => {
      urls.push(url);
      const page = pages[url];
      if (page instanceof Error) {
        throw page;
      }
      return page;
    },
  });
  return { urls, byKey: Object.fromEntries(verdicts.map((v) => [v.key, v])), verdicts };
}

test("COMPONENTS exports Actions, Package installation, and Claude Code with stable keys", () => {
  assert.deepEqual(COMPONENTS, [ACTIONS, NPM_INSTALL, CLAUDE_CODE]);
  assert.deepEqual(
    COMPONENTS.map(({ key, url, name }) => ({ key, url, name })),
    [
      {
        key: "actions",
        url: "https://www.githubstatus.com/api/v2/components.json",
        name: "Actions",
      },
      {
        key: "npm-install",
        url: "https://status.npmjs.org/api/v2/components.json",
        name: "Package installation",
      },
      {
        key: "claude-code",
        url: "https://status.claude.com/api/v2/components.json",
        name: "Claude Code",
      },
    ],
  );
});

test("readComponents defaults to COMPONENTS and returns key on every verdict without reading rollup", async () => {
  const sealedAll = Object.fromEntries(
    Object.entries(ALL_OK).map(([url, page]) => [url, sealed(page)]),
  );
  const { urls, byKey, verdicts } = await read(sealedAll);
  assert.deepEqual(urls, [ACTIONS.url, NPM_INSTALL.url, CLAUDE_CODE.url]);
  assert.equal(verdicts.length, 3);
  assert.deepEqual(byKey.actions, {
    key: "actions",
    host: "www.githubstatus.com",
    component: "Actions",
    status: "operational",
    verdict: "operational",
    reason: "",
  });
  assert.deepEqual(byKey["npm-install"], {
    key: "npm-install",
    host: "status.npmjs.org",
    component: "Package installation",
    status: "operational",
    verdict: "operational",
    reason: "",
  });
  assert.deepEqual(byKey["claude-code"], {
    key: "claude-code",
    host: "status.claude.com",
    component: "Claude Code",
    status: "operational",
    verdict: "operational",
    reason: "",
  });
});

test("group filtering ignores only exact boolean true via Object.is(c.group, true)", async () => {
  const { byKey } = await read({
    [ACTIONS.url]: pageFor([
      { name: "Actions", status: "major_outage", group: true },
      { name: "Actions", status: "operational", group: false },
    ]),
    [NPM_INSTALL.url]: pageFor([
      { name: "Package installation", status: "partial_outage", group: "group-id-1" },
    ]),
    [CLAUDE_CODE.url]: pageFor([{ name: "Claude Code", status: "operational", group: true }]),
  });

  assert.equal(byKey.actions.verdict, "operational");
  assert.equal(byKey.actions.status, "operational");

  assert.equal(byKey["npm-install"].verdict, "degraded");
  assert.equal(byKey["npm-install"].status, "partial_outage");

  assert.equal(byKey["claude-code"].verdict, "unknown");
  assert.equal(byKey["claude-code"].status, null);
  assert.match(byKey["claude-code"].reason, /^status\.claude\.com lists no Claude Code component/u);
});

test("readComponents marks unreadable pages and invalid statuses as unknown while preserving other components", async () => {
  for (const page of [
    new Error("fetch failed"),
    null,
    {},
    { components: "not-an-array" },
    pageFor([{ name: "Claude Code", status: 3, group: false }]),
  ]) {
    const { byKey } = await read({ ...ALL_OK, [CLAUDE_CODE.url]: page });
    assert.equal(byKey["claude-code"].key, "claude-code");
    assert.equal(byKey["claude-code"].verdict, "unknown");
    assert.equal(byKey["claude-code"].status, null);
    assert.match(byKey["claude-code"].reason, /^status\.claude\.com /u);
    assert.equal(byKey.actions.verdict, "operational");
    assert.equal(byKey["npm-install"].verdict, "operational");
  }
});
