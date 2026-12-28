// @ts-check
"use strict";

/** @param {unknown} error @returns {number | undefined} */
function httpStatus(error) {
  const isRequestError = typeof error === "object" && error !== null && "status" in error;
  return isRequestError && typeof error.status === "number" ? error.status : undefined;
}

/** @param {unknown} error */
function errorMessage(error) {
  return typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : "unknown error";
}

module.exports = { errorMessage, httpStatus };
