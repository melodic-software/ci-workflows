"use strict";

const needsAbility = (ability, isPresent) => ({
  skip: !isPresent && !process.env.CI && `this computer cannot ${ability}`,
});

module.exports = { needsAbility };
