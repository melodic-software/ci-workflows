"use strict";

const repoContext = (extra = {}) => ({
  repo: { owner: "melodic-software", repo: "ci-workflows" },
  ...extra,
});

const silentCore = { setOutput: () => {}, info: () => {} };

const now = () => Date.parse("2026-12-13T18:00:00Z");

module.exports = { now, repoContext, silentCore };
