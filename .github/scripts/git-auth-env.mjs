import process from "node:process";

export function buildGitEnv(env) {
  const gitEnv = { ...process.env };
  if (env.GH_TOKEN && env.GITHUB_SERVER_URL) {
    const basic = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString(
      "base64",
    );
    process.stdout.write(`::add-mask::${basic}\n`);
    Object.assign(gitEnv, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${env.GITHUB_SERVER_URL}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
  }
  return gitEnv;
}
