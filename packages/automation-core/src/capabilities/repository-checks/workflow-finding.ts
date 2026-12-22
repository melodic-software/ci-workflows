export interface WorkflowStructuralFinding {
  readonly rule:
    | "ban-env-scripts"
    | "max-if-operators"
    | "ban-if-fromjson"
    | "ban-if-format-packing"
    | "max-workflow-inputs"
    | "max-action-inputs"
    | "zero-workflow-comments"
    | "max-workflow-lines"
    | "require-job-timeout"
    | "require-sha-pins"
    | "ban-legacy-github-js";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly name?: string;
  readonly message: string;
}
