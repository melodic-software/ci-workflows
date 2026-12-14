"use strict";

function describeApiFailure(operation, error) {
  if (Number.isInteger(error?.status)) {
    return `${operation} failed (HTTP ${error.status})`;
  }
  const graphqlType = error?.errors?.[0]?.type;
  if (typeof graphqlType === "string" && /^[A-Z_]+$/u.test(graphqlType)) {
    return `${operation} failed (GraphQL ${graphqlType})`;
  }
  return `${operation} failed`;
}

module.exports = { describeApiFailure };
