import fs from "node:fs";
import path from "node:path";

function commitRange(env) {
  return {
    baseSha: env.MUTATION_BASE_SHA || "",
    headSha: env.MUTATION_HEAD_SHA || env.GITHUB_SHA || "",
  };
}

function modelRoute(env) {
  return {
    model: env.RESOLVED_MODEL || undefined,
    provider: env.RESOLVED_PROVIDER || undefined,
    harness: env.RESOLVED_HARNESS || undefined,
  };
}

function workflowRunUrlOf(env) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = env;
  return server && repo && runId ? `${server}/${repo}/actions/runs/${runId}` : undefined;
}

const PAYLOADS = {
  "arch-context-payload": ({ env, inTemp, runSuffix }) => ({
    payload: {
      partition: env.SCAN_PARTITION || "",
      repository: env.GITHUB_REPOSITORY || "",
      headSha: env.GITHUB_SHA || "",
      telemetryDir: inTemp("telemetry"),
      contextOutputFile: inTemp("arch-context", "context.json"),
    },
    outputs: { "artifact-name": `arch-scan-context-${runSuffix}` },
  }),
  "arch-filter-payload": ({ env, inTemp, runSuffix }) => {
    const sealedOutputFile = inTemp("arch-sealed", "sealed-architecture-disclosures.v1.json");
    const reportOutputFile = inTemp("arch-report", `arch-scan-report-${runSuffix}.v1.json`);
    const proposalsOutputFile = inTemp("arch-proposals.json");
    const summaryOutputFile = inTemp("arch-summary.md");
    return {
      payload: {
        partition: env.SCAN_PARTITION || "",
        repository: env.GITHUB_REPOSITORY || "",
        workflowRunId: env.GITHUB_RUN_ID || "",
        workflowRunUrl: workflowRunUrlOf(env),
        headSha: env.GITHUB_SHA || "",
        structuredOutputsDir: inTemp("arch-outputs"),
        existingIssuesFile: env.EXISTING_ISSUES_FILE || "",
        sealPublicKey: env.SEAL_PUBLIC_KEY || "",
        telemetryAvailable: env.TELEMETRY_AVAILABLE === "true",
        ...modelRoute(env),
        sealedOutputFile,
        reportOutputFile,
        proposalsOutputFile,
        summaryOutputFile,
      },
      outputs: {
        "report-file": reportOutputFile,
        "proposals-file": proposalsOutputFile,
        "summary-file": summaryOutputFile,
        "sealed-dir": path.dirname(sealedOutputFile),
      },
    };
  },
  "mutation-resolve-payload": ({ env, inTemp, runSuffix }) => ({
    payload: {
      ...commitRange(env),
      contextOutputFile: inTemp("mutation-gen-context", "context.json"),
    },
    outputs: { "artifact-name": `mutation-gen-context-${runSuffix}` },
  }),
  "mutation-partition-payload": ({ env, inTemp, runSuffix }) => {
    const partitionsDir = inTemp("mutation-partitions");
    return {
      payload: {
        ...commitRange(env),
        structuredOutputsDir: inTemp("mutation-gen-outputs"),
        partitionsDir,
      },
      outputs: {
        "artifact-name": `mutation-partitions-${runSuffix}`,
        "partitions-dir": partitionsDir,
      },
    };
  },
  "mutation-exec-payload": ({ env, inTemp, runSuffix }) => {
    const index = env.PARTITION_INDEX || "0";
    const receiptOutputFile = inTemp(
      "mutation-receipt",
      `receipt-${String(index).padStart(2, "0")}.v1.json`,
    );
    return {
      payload: {
        partitionSpecFile: inTemp("mutation-partitions", env.SPEC_FILE || "partition-00.v1.json"),
        receiptOutputFile,
      },
      outputs: {
        "artifact-name": `mutation-receipt-${index}-${runSuffix}`,
        "receipt-dir": path.dirname(receiptOutputFile),
      },
    };
  },
  "mutation-triage-payload": ({ env, inTemp, runSuffix }) => ({
    payload: {
      ...commitRange(env),
      receiptsDir: inTemp("mutation-receipts"),
      contextOutputFile: inTemp("mutation-triage-context", "context.json"),
    },
    outputs: { "artifact-name": `mutation-triage-context-${runSuffix}` },
  }),
  "mutation-merge-payload": ({ env, inTemp, runSuffix }) => {
    const reportOutputFile = inTemp("mutation-report", `mutation-report-${runSuffix}.v1.json`);
    const summaryOutputFile = inTemp("mutation-summary.md");
    return {
      payload: {
        headSha: commitRange(env).headSha,
        workflowRunUrl: workflowRunUrlOf(env),
        generationFile: inTemp("mutation-partitions", "generation-chain.v1.json"),
        receiptsDir: inTemp("mutation-receipts"),
        triageOutputsDir: inTemp("mutation-triage-outputs"),
        ...modelRoute(env),
        reportOutputFile,
        summaryOutputFile,
      },
      outputs: {
        "report-file": reportOutputFile,
        "summary-file": summaryOutputFile,
        "report-dir": path.dirname(reportOutputFile),
      },
    };
  },
};

export function runScanMutationPayloadAction(kind, env) {
  if (!Object.hasOwn(PAYLOADS, kind)) return null;
  const runnerTemp = env.RUNNER_TEMP || process.cwd();
  const inTemp = (...names) => path.join(runnerTemp, ...names);
  const runSuffix = `${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}`;
  const { payload, outputs } = PAYLOADS[kind]({ env, inTemp, runSuffix });
  const outPath = env.PAYLOAD_FILE || inTemp(`${kind}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  return Object.entries(outputs)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");
}
