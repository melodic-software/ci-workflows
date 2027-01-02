"use strict";

const isCheckRun = Boolean(process.env.CI && process.env.GITHUB_RUN_ID);

const needsAbility = (ability, isPresent) => ({
  skip: !isPresent && !isCheckRun && `this computer cannot ${ability}`,
});

module.exports = { needsAbility };
