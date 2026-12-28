// @ts-check
import {
  loadTrustedList,
  STANDARDS_LIST_PATH,
  trustedListPath,
} from "../../scripts/trusted-actors/trusted-actors-core.mjs";

export { loadTrustedList, STANDARDS_LIST_PATH, trustedListPath };

/** @import { AccountIdentity, ActorIds, TrustedList } from "./types.ts" */

const MEMBER_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

/** @param {NodeJS.ProcessEnv} env @param {(message: string) => void} warn @returns {TrustedList} */
export function readTrustedList(env, warn) {
  try {
    return loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH));
  } catch (error) {
    const message =
      typeof error === "object" && error !== null && "message" in error && error.message;
    warn(`Trusted accounts could not be read: ${message || error}`);
    return { ids: new Set(), humans: new Set(), logins: new Map() };
  }
}

/** @param {AccountIdentity} account @param {ActorIds} ids */
export const isTrustedAccount = ({ id, association }, ids) =>
  MEMBER_ASSOCIATIONS.has(String(association ?? "").toUpperCase()) || ids.has(id);
