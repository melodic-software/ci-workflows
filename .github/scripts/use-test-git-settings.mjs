import { devNull } from "node:os";

import gitFixtures from "./git-fixtures.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG, {
  GITHUB_ENV: devNull,
  GITHUB_OUTPUT: devNull,
  GITHUB_PATH: devNull,
  GITHUB_STEP_SUMMARY: devNull,
});
delete process.env.STANDARDS_DIR;
if (!process.env.RUNNER_TEMP) delete process.env.GITHUB_ACTIONS;
