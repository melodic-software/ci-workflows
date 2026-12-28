import gitFixtures from "./git-fixtures.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);
