"use strict";

const ACCESS_RANK = { none: 0, read: 1, write: 2 };

const grants = (permissions, scope, access) =>
  (ACCESS_RANK[{ "read-all": "read", "write-all": "write" }[permissions] ?? permissions?.[scope]] ??
    0) >= ACCESS_RANK[access];

function requestedPermissions(document) {
  const requested = {};
  for (const node of [document, ...Object.values(document.jobs ?? {})]) {
    const declared = node?.permissions ?? {};
    const block = typeof declared === "string" ? { [declared]: "write" } : declared;
    for (const [scope, access] of Object.entries(block)) {
      if (!grants(requested, scope, access)) requested[scope] = access;
    }
  }
  return requested;
}

module.exports = Object.freeze({ grants, requestedPermissions });
