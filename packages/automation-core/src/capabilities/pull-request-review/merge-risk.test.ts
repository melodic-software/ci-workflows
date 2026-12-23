import assert from "node:assert/strict";
import test from "node:test";

import {
  isAllowedTestOnlyDeltaFile,
  isSecuritySensitiveChange,
  scoreMergeRisk,
  shouldSkipSecurityReview,
} from "./index.ts";
import { SECURITY_PATH_PATTERN } from "./merge-risk.ts";

test("merge-risk path-segment precision avoids substring, routine doc, and routine test false positives while keeping full recall", () => {
  const fileChange = (filename: string) => ({
    filename,
    additions: 5,
    deletions: 2,
    changes: 7,
  });

  for (const securityPath of [
    ".github/workflows/deploy.yml",
    ".claude/settings.json",
    "CODEOWNERS",
    ".github/CODEOWNERS",
    "src/AuthMiddleware.ts",
    "src/myAuthClient.ts",
    "src/OIDCAuth.ts",
    "src/authn.ts",
    "src/authz.ts",
    "src/OAuth2Provider.ts",
    "src/TokenBroker.cs",
    "src/JWTToken.ts",
    "src/OAuth2Token.ts",
    "src/laneTokens.ts",
    "src/SecretManager.ts",
    "src/APISecret.ts",
    "src/v2Secret.ts",
    "src/PermissionGuard.ts",
    "src/TrustRoot.ts",
    "src/untrusted-input.ts",
    "docs/SECURITY.md",
    "docs/review/auth-policy.md",
    "docs/contracts/token-contract.md",
    "docs/conventions/secret-rules.md",
    ".github/scripts/check-trusted-trigger.test.cjs",
    "plugins/guardrails/hooks/auth-check.test.sh",
  ]) {
    assert.equal(
      SECURITY_PATH_PATTERN.test(securityPath),
      true,
      `SECURITY_PATH_PATTERN recall: ${securityPath}`,
    );
    const assessment = scoreMergeRisk({ files: [fileChange(securityPath)] });
    assert.equal(
      assessment.signals.some((signal) => signal.id === "security-path"),
      true,
      `scoreMergeRisk security-path recall: ${securityPath}`,
    );
    assert.equal(
      assessment.escalateToLlm,
      true,
      `escalateToLlm recall: ${securityPath}`,
    );
  }

  for (const billingPath of [
    "infra/billing/plan.ts",
    "src/BillingService.cs",
    "src/AWSBilling.ts",
    "src/cost-guard.ts",
    "src/CostEstimator.ts",
    "src/APICost.ts",
    "infra/runner.tf",
    "src/ci-runner.ts",
    "src/RunnerPool.cs",
    "pulumi/index.ts",
    "Pulumi.prod.yaml",
    "terraform/main.tf",
    "infra/main.tf",
    "infra/prod.tfvars",
    "infra/storage.bicep",
    "infra/prod.bicepparam",
    "azure/rg.json",
    "src/AzureClient.ts",
    "iac/stacks/prod.ts",
    "github-iac/config.json",
    "src/AzureIaC.ts",
    "src/QUOTA.json",
    "src/QuotaRefresh.cs",
  ]) {
    const assessment = scoreMergeRisk({ files: [fileChange(billingPath)] });
    assert.equal(
      assessment.signals.some((signal) => signal.id === "billing"),
      true,
      `scoreMergeRisk billing recall: ${billingPath}`,
    );
    assert.equal(
      assessment.escalateToLlm,
      true,
      `billing escalateToLlm recall: ${billingPath}`,
    );
  }

  for (const benignSubstringPath of [
    "src/author.ts",
    "AUTHORS.md",
    "src/coauthor.ts",
    "src/AuthorProfile.ts",
    "packages/automation-core/src/capabilities/code-tidying/clone-tokenizer.ts",
    "src/tokenize.ts",
    "src/Tokenizer.cs",
    "src/JWTTokenizer.ts",
    "src/TOKENIZER.md",
    "src/secretary.ts",
    "src/entrust.ts",
    "src/distrust.ts",
    "src/barback.ts",
    "src/diacritic.ts",
    "src/maniac.ts",
    "src/zodiac.ts",
    "src/acoustic.ts",
    "src/accost.ts",
    "src/forerunner.ts",
    "src/frontrunner.ts",
    "src/test-runner.ts",
    "src/TestRunner.ts",
    "src/TESTRunner.ts",
    "scripts/spec-runner.mjs",
  ]) {
    assert.equal(
      SECURITY_PATH_PATTERN.test(benignSubstringPath),
      false,
      `SECURITY_PATH_PATTERN negative: ${benignSubstringPath}`,
    );
    const assessment = scoreMergeRisk({
      files: [fileChange(benignSubstringPath)],
    });
    assert.deepEqual(
      assessment.signals,
      [],
      `scoreMergeRisk negative substring: ${benignSubstringPath}`,
    );
    assert.equal(assessment.escalateToLlm, false);
    assert.equal(assessment.tier, "low");
  }

  for (const routineDocOrTestPath of [
    "docs/quota-guide.md",
    "docs/runner-setup.md",
    "docs/token-usage.md",
    "docs/billing-faq.md",
    "docs/auth-overview.md",
    ".changes/guardrails/fix-quota-note.md",
    "README-runner.md",
    "packages/core/src/quota-format.test.ts",
    "packages/core/src/runner-state.spec.ts",
    "tests/token-format.test.ts",
    "packages/core/src/__tests__/billing-view.test.ts",
    "tests/test_quota_helper.py",
    "pkg/cost_test.go",
  ]) {
    const assessment = scoreMergeRisk({
      files: [fileChange(routineDocOrTestPath)],
    });
    assert.deepEqual(
      assessment.signals,
      [],
      `routine doc/test must not trigger escalation: ${routineDocOrTestPath}`,
    );
    assert.equal(assessment.escalateToLlm, false);
    assert.equal(assessment.tier, "low");
  }

  const routineDocRisk = scoreMergeRisk({
    files: [
      fileChange("docs/token-usage.md"),
      fileChange("docs/quota-guide.md"),
    ],
  });
  assert.equal(routineDocRisk.tier, "low");
  assert.equal(
    shouldSkipSecurityReview({
      files: [
        {
          filename: "docs/token-usage.md",
          oldMode: "100644",
          newMode: "100644",
        },
        {
          filename: "docs/quota-guide.md",
          oldMode: "100644",
          newMode: "100644",
        },
      ],
      mergeRiskTier: routineDocRisk.tier,
    }).skip,
    true,
  );

  assert.equal(
    isSecuritySensitiveChange({
      files: [{ filename: "src/JWTToken.ts" }],
      filesTruncated: false,
    }),
    true,
  );
  assert.equal(
    isAllowedTestOnlyDeltaFile({
      filename: "packages/core/src/OIDCAuth.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    }),
    false,
  );
});
