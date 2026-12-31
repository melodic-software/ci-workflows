"use strict";

/**
 * Options for a test that needs something which some computers refuse or lack.
 * CI never skips it, so an ability that is lost there fails the test.
 */
const needsAbility = (ability, isPresent) => ({
  skip: !isPresent && !process.env.CI && `this computer cannot ${ability}`,
});

module.exports = { needsAbility };
