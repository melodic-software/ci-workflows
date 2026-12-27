import {
  loadTrustedList,
  STANDARDS_LIST_PATH,
  trustedListPath,
} from "../../scripts/standards-engines/trusted-actors/trusted-actors-core.mjs";

export { loadTrustedList, STANDARDS_LIST_PATH, trustedListPath };

const MEMBER_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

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
