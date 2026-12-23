"use strict";

const { normalizePolicyEcosystem } = require("./gate.cjs");

const DEPENDENCY_FILES = {
  "github-actions": [
    /^\.github\/workflows\/[^/]+\.ya?ml$/u,
    /^\.github\/workflows\/actions\.lock$/u,
    /(?:^|\/)action\.ya?ml$/u,
  ],
  npm: [/(?:^|\/)package(?:-lock)?\.json$/u],
  pip: [/(?:^|\/)requirements[^/]*\.(?:txt|in)$/u, /(?:^|\/)pyproject\.toml$/u],
  uv: [/(?:^|\/)(?:pyproject\.toml|uv\.lock)$/u],
  nuget: [
    /(?:^|\/)[^/]+\.(?:cs|fs|vb)proj$/u,
    /(?:^|\/)Directory\.(?:Packages|Build)\.props$/u,
    /(?:^|\/)packages\.lock\.json$/u,
    /(?:^|\/)dotnet-tools\.json$/u,
  ],
  "dotnet-sdk": [/(?:^|\/)global\.json$/u],
  gomod: [/(?:^|\/)go\.(?:mod|sum)$/u],
  docker: [/(?:^|\/)Dockerfile[^/]*$/u],
};

/** Why the files of a pull request are not only the dependency files of its ecosystem, or "". */
async function fileRefusal({ github, repo, pr }) {
  const ecosystem = normalizePolicyEcosystem(pr.head.ref.split("/")[1]);
  const allowed = Object.hasOwn(DEPENDENCY_FILES, ecosystem)
    ? DEPENDENCY_FILES[ecosystem]
    : [];
  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...repo,
    pull_number: pr.number,
    per_page: 100,
  });
  if (files.length === 0) return "it changes no file";
  const other = files.find(
    ({ filename, status }) =>
      status !== "modified" || !allowed.some((file) => file.test(filename)),
  );
  return other
    ? `${other.filename} is ${other.status}, which a ${ecosystem} update does not do`
    : "";
}

module.exports = { DEPENDENCY_FILES, fileRefusal };
