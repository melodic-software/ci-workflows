import gitFixtures from "./git-fixtures.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);
delete process.env.STANDARDS_DIR;
if (!process.env.RUNNER_TEMP) delete process.env.GITHUB_ACTIONS;
