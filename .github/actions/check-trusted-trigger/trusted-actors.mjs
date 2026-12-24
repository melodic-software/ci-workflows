import { readFileSync } from "node:fs";

import { isPlainObject } from "./pull-checks.mjs";

export const STANDARDS_LIST_PATH = "components/trusted-actors/trusted-actors.json";

export function trustedListPath(env, given) {
  if (env.STANDARDS_DIR) {
    return `${env.STANDARDS_DIR}/${STANDARDS_LIST_PATH}`;
  }
  if (given) {
    return given;
  }
  throw new Error(
    "no standards checkout (STANDARDS_DIR is unset), so the trusted-actor list cannot be read",
  );
}

const MEMBER_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);
const ACTOR_KEYS = ["id", "kind", "login"];
const KINDS = new Set(["human", "bot"]);

const sortedKeys = (object) =>
  Object.keys(object)
    .sort((a, b) => (a < b ? -1 : 1))
    .join();

const readRawTrustedActors = (path) => JSON.parse(readFileSync(path, "utf8"));

export function loadTrustedList(listPath) {
  const list = readRawTrustedActors(listPath);
  if (
    !isPlainObject(list) ||
    sortedKeys(list) !== "actors,version" ||
    list.version !== 1 ||
    !Array.isArray(list.actors)
  ) {
    throw new Error("trusted-actor list does not match its schema");
  }
  const ids = new Set();
  const humans = new Set();
  const logins = new Map();
  for (const actor of list.actors) {
    if (
      !isPlainObject(actor) ||
      sortedKeys(actor) !== ACTOR_KEYS.join() ||
      !Number.isInteger(actor.id) ||
      actor.id < 1 ||
      typeof actor.login !== "string" ||
      !KINDS.has(actor.kind)
    ) {
      throw new Error("trusted-actor entry does not match its schema");
    }
    ids.add(actor.id);
    if (actor.kind === "human") {
      humans.add(actor.id);
    }
    logins.set(actor.login.toLowerCase(), actor.id);
  }
  return { ids, humans, logins };
}

export function readTrustedList(env, warn) {
  try {
    return loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH));
  } catch (error) {
    warn(`Trusted accounts could not be read: ${error.message || error}`);
    return { ids: new Set(), humans: new Set(), logins: new Map() };
  }
}

export const isTrustedAccount = ({ id, association }, ids) =>
  MEMBER_ASSOCIATIONS.has(String(association ?? "").toUpperCase()) || ids.has(id);
