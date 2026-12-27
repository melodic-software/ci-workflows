"use strict";

const FALLBACK_SECRET = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";

function secretName(role, leg) {
  if (leg === "fallback") return FALLBACK_SECRET;
  const prefix = role.toUpperCase().replaceAll("-", "_");
  return `${prefix}_${leg === "key" ? "CLAUDE_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"}`;
}

module.exports = { FALLBACK_SECRET, secretName };
