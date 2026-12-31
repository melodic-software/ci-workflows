import gitFixtures from "./git-fixtures.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);
// Why: a test that downloads the standards fails if the caller names a checkout as the download root.
delete process.env.STANDARDS_DIR;
// Why: an agent's shell has GITHUB_ACTIONS without RUNNER_TEMP, a pair that the driver refuses.
if (!process.env.RUNNER_TEMP) delete process.env.GITHUB_ACTIONS;
