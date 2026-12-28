"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const LANE = "ad-hoc-agent";
const PUSH_ALLOWED = { enabled: true, allowedEffects: ["branch-push", "pull-request-write"] };
const noOpenPrs = async () => ({ repositoryCount: 0, capabilityCount: 0 });

function writableCheckout(config = {}) {
  const root = makeTemporaryDirectory("ad-hoc-policy-");
  fs.writeFileSync(
    path.join(root, "automation.json"),
    JSON.stringify({ schemaVersion: 1, capabilities: { [LANE]: PUSH_ALLOWED }, ...config }),
  );
  return root;
}

module.exports = { LANE, PUSH_ALLOWED, noOpenPrs, writableCheckout };
