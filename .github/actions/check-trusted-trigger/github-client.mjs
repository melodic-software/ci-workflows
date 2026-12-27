import {
  createGitHubClientFactory,
  graphQLReader,
  nextLink,
} from "../../scripts/standards-engines/github-api-client/github-client-core.mjs";
import {
  GitHubError,
  isFault,
} from "../../scripts/standards-engines/github-api-client/github-request-core.mjs";
import * as rateGuard from "../setup-api-budget/rate-guard.mjs";
import { printLine } from "./print-line.mjs";

const { commitPulls, createGitHub } = createGitHubClientFactory({
  rateGuard,
  defaultLatch: () => rateGuard.createRateLimitLatch({ hold: true }),
  defaultLog: printLine,
});

export { commitPulls, createGitHub, GitHubError, graphQLReader, isFault, nextLink };
