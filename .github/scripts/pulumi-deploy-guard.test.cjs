"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { compareCodeUnits } = require("#automation-core/types");

const ACTION_DIR = path.join(__dirname, "..", "actions", "verify-pulumi-deploy-policy");
const read = (...parts) => fs.readFileSync(path.join(ACTION_DIR, ...parts), "utf8");
const guard = read("guard.sh");
const contract = JSON.parse(read("contracts", "pulumi-oidc-policies.json"));

test("the guard never prints stack secrets", () => {
  assert.doesNotMatch(guard, /--show-secrets|set -x/u);
});

test("bundled OIDC contract is exact, wildcard-free, and covers the organization IaC repositories", () => {
  assert.equal(contract.schemaVersion, 2);
  assert.equal(contract.organization, "kyle-sexton");
  assert.equal(contract.issuerUrl, "https://token.actions.githubusercontent.com");
  assert.equal(contract.personalAllowPolicies.length, 2);
  const identities = {
    "melodic-software/github-iac": {
      ownerId: "58273638",
      repositoryId: "1277417810",
      jobWorkflowRef:
        ":job_workflow_ref:melodic-software/github-iac/.github/workflows/release-deploy.yml@refs/heads/main",
    },
    "melodic-software/azure-iac": {
      ownerId: "58273638",
      repositoryId: "1404939524",
      jobWorkflowRef:
        ":job_workflow_ref:melodic-software/azure-iac/.github/workflows/release-deploy.yml@refs/heads/main",
    },
  };
  assert.deepEqual(
    contract.personalAllowPolicies.map((policy) => policy.rules.repository).sort(),
    Object.keys(identities).sort(compareCodeUnits),
  );
  for (const policy of contract.personalAllowPolicies) {
    const identity = identities[policy.rules.repository];
    const [owner, repository] = policy.rules.repository.split("/");
    assert.equal(policy.decision, "allow");
    assert.equal(policy.tokenType, "personal");
    assert.deepEqual(policy.authorizedPermissions, []);
    assert.equal(policy.rules.ref, "refs/heads/main");
    assert.equal(policy.rules.ref_type, "branch");
    assert.equal(policy.rules.environment, `${repository}-production`);
    assert.equal(policy.rules.event_name, "workflow_dispatch");
    assert.equal(policy.rules.runner_environment, "github-hosted");
    assert.equal(policy.rules.repository_visibility, "private");
    assert.equal(policy.rules.repository_owner_id, identity.ownerId);
    assert.equal(policy.rules.repository_id, identity.repositoryId);
    assert.equal(policy.rules.actor_id, "153232337");
    assert.equal(policy.rules.run_attempt, "1");
    assert.equal(policy.rules.aud, "urn:pulumi:org:kyle-sexton");
    assert.equal(
      policy.rules.sub,
      `repo:${owner}@${identity.ownerId}/${repository}@${identity.repositoryId}:environment:${repository}-production${identity.jobWorkflowRef}`,
    );
    assert.equal(policy.rules.workflow, "Release Deploy");
    for (const [name, ruleValue] of Object.entries(policy.rules)) {
      if (name !== "sub") {
        assert.doesNotMatch(ruleValue, /[*?.]/u);
      }
    }
  }
});
