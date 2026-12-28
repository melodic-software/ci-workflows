"use strict";

/** Every step of a job in order, with the steps of each `parallel` group in its place. */
function flattenSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .filter((step) => step && typeof step === "object")
    .flatMap((step) => (Array.isArray(step.parallel) ? flattenSteps(step.parallel) : [step]));
}

module.exports = { flattenSteps };
