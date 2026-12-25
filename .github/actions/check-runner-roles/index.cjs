"use strict";

const { main } = require("../../scripts/check-runner-roles.cjs");

process.exitCode = main(process.env, undefined, process.argv.slice(2));
