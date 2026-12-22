import fs from "node:fs";
import path from "node:path";

/**
 * Build injection-safe JSON payloads for Wave 1C `run-automation-core` commands
 * from job/step environment variables.
 */
export function runWave1cPayloadAction(kind, env) {
  const runnerTemp = env.RUNNER_TEMP || process.cwd();

  if (kind === "arch-context-payload") {
    const telemetryDir = path.join(runnerTemp, "telemetry");
    const contextOutputFile = path.join(
      runnerTemp,
      "arch-context",
      "context.json",
    );
    const payload = {
      partition: env.SCAN_PARTITION || "",
      repository: env.GITHUB_REPOSITORY || "",
      headSha: env.GITHUB_SHA || "",
      telemetryDir,
      contextOutputFile,
    };
    const outPath =
      env.PAYLOAD_FILE || path.join(runnerTemp, "arch-context-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `artifact-name=arch-scan-context-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}\n`;
  }

  if (kind === "arch-filter-payload") {
    const outDir = path.join(runnerTemp, "arch-outputs");
    const sealedOutputFile = path.join(
      runnerTemp,
      "arch-sealed",
      "sealed-architecture-disclosures.v1.json",
    );
    const reportOutputFile = path.join(
      runnerTemp,
      "arch-report",
      `arch-scan-report-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}.v1.json`,
    );
    const proposalsOutputFile = path.join(runnerTemp, "arch-proposals.json");
    const summaryOutputFile = path.join(runnerTemp, "arch-summary.md");
    const payload = {
      partition: env.SCAN_PARTITION || "",
      repository: env.GITHUB_REPOSITORY || "",
      workflowRunId: env.GITHUB_RUN_ID || "",
      workflowRunUrl:
        env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
          ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined,
      headSha: env.GITHUB_SHA || "",
      structuredOutputsDir: outDir,
      existingIssuesFile: env.EXISTING_ISSUES_FILE || "",
      sealPublicKey: env.SEAL_PUBLIC_KEY || "",
      telemetryAvailable: env.TELEMETRY_AVAILABLE === "true",
      model: env.RESOLVED_MODEL || undefined,
      provider: env.RESOLVED_PROVIDER || undefined,
      harness: env.RESOLVED_HARNESS || undefined,
      sealedOutputFile,
      reportOutputFile,
      proposalsOutputFile,
      summaryOutputFile,
    };
    const outPath =
      env.PAYLOAD_FILE || path.join(runnerTemp, "arch-filter-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `report-file=${reportOutputFile}\nproposals-file=${proposalsOutputFile}\nsummary-file=${summaryOutputFile}\nsealed-dir=${path.dirname(sealedOutputFile)}\n`;
  }

  if (kind === "mutation-resolve-payload") {
    const contextOutputFile = path.join(
      runnerTemp,
      "mutation-gen-context",
      "context.json",
    );
    const payload = {
      baseSha: env.MUTATION_BASE_SHA || "",
      headSha: env.MUTATION_HEAD_SHA || env.GITHUB_SHA || "",
      contextOutputFile,
    };
    const outPath =
      env.PAYLOAD_FILE ||
      path.join(runnerTemp, "mutation-resolve-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `artifact-name=mutation-gen-context-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}\n`;
  }

  if (kind === "mutation-partition-payload") {
    const partitionsDir = path.join(runnerTemp, "mutation-partitions");
    const payload = {
      baseSha: env.MUTATION_BASE_SHA || "",
      headSha: env.MUTATION_HEAD_SHA || env.GITHUB_SHA || "",
      structuredOutputsDir: path.join(runnerTemp, "mutation-gen-outputs"),
      partitionsDir,
    };
    const outPath =
      env.PAYLOAD_FILE ||
      path.join(runnerTemp, "mutation-partition-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `artifact-name=mutation-partitions-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}\npartitions-dir=${partitionsDir}\n`;
  }

  if (kind === "mutation-exec-payload") {
    const specFile = path.join(
      runnerTemp,
      "mutation-partitions",
      env.SPEC_FILE || "partition-00.v1.json",
    );
    const receiptFile = path.join(
      runnerTemp,
      "mutation-receipt",
      `receipt-${String(env.PARTITION_INDEX || "0").padStart(2, "0")}.v1.json`,
    );
    const payload = {
      partitionSpecFile: specFile,
      receiptOutputFile: receiptFile,
    };
    const outPath =
      env.PAYLOAD_FILE || path.join(runnerTemp, "mutation-exec-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `artifact-name=mutation-receipt-${env.PARTITION_INDEX || "0"}-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}\nreceipt-dir=${path.dirname(receiptFile)}\n`;
  }

  if (kind === "mutation-triage-payload") {
    const contextOutputFile = path.join(
      runnerTemp,
      "mutation-triage-context",
      "context.json",
    );
    const payload = {
      baseSha: env.MUTATION_BASE_SHA || "",
      headSha: env.MUTATION_HEAD_SHA || env.GITHUB_SHA || "",
      receiptsDir: path.join(runnerTemp, "mutation-receipts"),
      contextOutputFile,
    };
    const outPath =
      env.PAYLOAD_FILE || path.join(runnerTemp, "mutation-triage-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `artifact-name=mutation-triage-context-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}\n`;
  }

  if (kind === "mutation-merge-payload") {
    const reportOutputFile = path.join(
      runnerTemp,
      "mutation-report",
      `mutation-report-${env.GITHUB_RUN_ID || "0"}-${env.GITHUB_RUN_ATTEMPT || "1"}.v1.json`,
    );
    const summaryOutputFile = path.join(runnerTemp, "mutation-summary.md");
    const payload = {
      headSha: env.MUTATION_HEAD_SHA || env.GITHUB_SHA || "",
      workflowRunUrl:
        env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
          ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined,
      generationFile: path.join(
        runnerTemp,
        "mutation-partitions",
        "generation-chain.v1.json",
      ),
      receiptsDir: path.join(runnerTemp, "mutation-receipts"),
      triageOutputsDir: path.join(runnerTemp, "mutation-triage-outputs"),
      model: env.RESOLVED_MODEL || undefined,
      provider: env.RESOLVED_PROVIDER || undefined,
      harness: env.RESOLVED_HARNESS || undefined,
      reportOutputFile,
      summaryOutputFile,
    };
    const outPath =
      env.PAYLOAD_FILE || path.join(runnerTemp, "mutation-merge-payload.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    return `report-file=${reportOutputFile}\nsummary-file=${summaryOutputFile}\nreport-dir=${path.dirname(reportOutputFile)}\n`;
  }

  return null;
}
