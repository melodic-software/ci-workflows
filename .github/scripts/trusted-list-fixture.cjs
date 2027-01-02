"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const LISTED_PERSON = { __typename: "User", login: "listed-person", databaseId: 2 };
const LANES_BOT = { __typename: "Bot", login: "melodic-automation-lanes", databaseId: 337595936 };

const STANDARDS_DIR = makeTemporaryDirectory("trusted-list-");
fs.cpSync(path.join(__dirname, "../../fixtures/text-rules"), STANDARDS_DIR, { recursive: true });
const listDirectory = path.join(STANDARDS_DIR, "components/trusted-actors");
fs.mkdirSync(listDirectory, { recursive: true });
fs.writeFileSync(
  path.join(listDirectory, "trusted-actors.json"),
  JSON.stringify({
    version: 1,
    actors: [
      { id: 2, login: "listed-person", kind: "human" },
      { id: 49699333, login: "dependabot[bot]", kind: "bot" },
      { id: 337595936, login: "melodic-automation-lanes[bot]", kind: "bot" },
    ],
  }),
);
const policyDirectory = path.join(STANDARDS_DIR, "standards/review");
fs.mkdirSync(policyDirectory, { recursive: true });
fs.writeFileSync(
  path.join(policyDirectory, "policy-defaults.md"),
  "# Policy\n\n## Owner stop contract\n\n- **Cost:** anything new.\n",
);

module.exports = { LANES_BOT, LISTED_PERSON, STANDARDS_DIR };
