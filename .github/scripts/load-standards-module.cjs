"use strict";

const fs = require("node:fs");
const moduleApi = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const VENDOR_YAML_URL = pathToFileURL(
  path.resolve(__dirname, "..", "..", "vendor", "yaml.min.cjs"),
).href;

let yamlFallbackHookRegistered = false;

function ensureYamlFallbackHook() {
  if (yamlFallbackHookRegistered || typeof moduleApi.registerHooks !== "function") {
    return;
  }
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "yaml") {
        return nextResolve(specifier, context);
      }
      try {
        return nextResolve(specifier, context);
      } catch {
        return { shortCircuit: true, url: VENDOR_YAML_URL };
      }
    },
  });
  yamlFallbackHookRegistered = true;
}

function readTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function loadStandardsModuleFromRoot(standardsRoot, relativeModulePath) {
  const trimmed = readTrimmed(standardsRoot);
  if (trimmed === "") {
    return null;
  }
  const resolvedRoot = path.resolve(trimmed);
  const modulePath = path.join(resolvedRoot, relativeModulePath);
  if (!fs.existsSync(modulePath) || !fs.statSync(modulePath).isFile()) {
    return null;
  }
  ensureYamlFallbackHook();
  return {
    module: require(modulePath),
    modulePath,
    standardsRoot: resolvedRoot,
  };
}

function loadStandardsModule(env, relativeModulePath) {
  const explicit =
    readTrimmed(env?.INPUT_STANDARDS_ROOT) || readTrimmed(env?.["INPUT_STANDARDS-ROOT"]);
  if (explicit !== "") {
    const loaded = loadStandardsModuleFromRoot(explicit, relativeModulePath);
    return loaded === null ? null : { ...loaded, fromAmbient: false };
  }
  const ambient = readTrimmed(env?.STANDARDS_DIR);
  if (ambient !== "") {
    const loaded = loadStandardsModuleFromRoot(ambient, relativeModulePath);
    return loaded === null ? null : { ...loaded, fromAmbient: true };
  }
  return null;
}

module.exports = Object.freeze({
  loadStandardsModule,
  loadStandardsModuleFromRoot,
});
