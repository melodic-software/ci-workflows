import {
  loadTrustedList,
  STANDARDS_LIST_PATH,
  trustedListPath,
} from "../../scripts/trusted-actors/trusted-actors-core.mjs";

export { loadTrustedList, STANDARDS_LIST_PATH, trustedListPath };

export const EMPTY_TRUSTED_LIST = Object.freeze({
  ids: new Set(),
  humans: new Set(),
  logins: new Map(),
});

const MEMBER_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

export function readTrustedList(env, warn) {
  try {
    return loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH));
  } catch (error) {
    warn(`Trusted accounts could not be read: ${error.message || error}`);
    return EMPTY_TRUSTED_LIST;
  }
}

export const isTrustedAccount = ({ id, association }, ids) =>
  MEMBER_ASSOCIATIONS.has(String(association ?? "").toUpperCase()) || ids.has(id);
