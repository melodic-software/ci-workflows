"use strict";

const SYNC_ID_NAMES = ["BASE_SHA", "BASE_TREE", "PREPARED_TREE"];

function malformedSyncIds(env) {
  return SYNC_ID_NAMES.filter(
    (name) => !/^[0-9a-f]{40}$/u.test(env[name] ?? ""),
  );
}

function holdsPreparedSync({ env, headTree, headParents }) {
  return (
    env.PREPARED_TREE !== env.BASE_TREE &&
    headTree === env.PREPARED_TREE &&
    headParents.length === 1 &&
    headParents[0] === env.BASE_SHA
  );
}

module.exports = { holdsPreparedSync, malformedSyncIds };
