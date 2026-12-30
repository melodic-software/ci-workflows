import gitFixtures from "./git-fixtures.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);
// Why: a test that downloads the standards fails if the caller names a checkout as the download root.
delete process.env.STANDARDS_DIR;
