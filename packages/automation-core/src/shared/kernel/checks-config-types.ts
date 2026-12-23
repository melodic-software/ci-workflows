/**
 * Pure TypeScript checks configuration IR contracts (`checks.staticAnalysis`, `checks.runChecks`, `checks.codeql`, `checks.prContract`).
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

export type StaticAnalysisMode = "auto" | "enforcing" | "advisory";

export interface StaticAnalysisExclusion {
  readonly glob: string;
  readonly reason: string;
}

export interface StaticAnalysisToolConfig {
  readonly enabled?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly mode?: StaticAnalysisMode | undefined;
  readonly includePlugins?: boolean | undefined;
  readonly exclude?: readonly StaticAnalysisExclusion[] | undefined;
}

export interface StaticAnalysisChecksConfig {
  readonly mode?: StaticAnalysisMode | undefined;
  readonly tools?: Readonly<Record<string, StaticAnalysisToolConfig>> | undefined;
}

export type StringOrStringArray = string | readonly string[];

export interface RunChecksConfig {
  readonly typos?: boolean | undefined;
  readonly typosExclude?: string | undefined;
  readonly typosPaths?: string | undefined;
  readonly gitleaks?: boolean | undefined;
  readonly editorconfig?: boolean | undefined;
  readonly editorconfigExclude?: string | undefined;
  readonly markdown?: boolean | undefined;
  readonly markdownGlobs?: StringOrStringArray | undefined;
  readonly markdownExtraGlobs?: StringOrStringArray | undefined;
  readonly shellcheck?: boolean | undefined;
  readonly shellGlobs?: StringOrStringArray | undefined;
  readonly shellExtraExcludeCodes?: string | undefined;
  readonly actionlint?: boolean | undefined;
  readonly execBit?: boolean | undefined;
  readonly machineSpecificPaths?: boolean | undefined;
  readonly machineSpecificPathsExclude?: string | undefined;
  readonly eolRenormalize?: boolean | undefined;
  readonly commentHygiene?: boolean | undefined;
  readonly commentHygieneExclude?: string | undefined;
  readonly commentLint?: boolean | undefined;
  readonly lycheeOffline?: boolean | undefined;
  readonly lycheeOfflineExclude?: string | undefined;
  readonly checkJsonschema?: boolean | undefined;
  readonly checkJsonschemaFiles?: string | undefined;
  readonly checkJsonschemaBuiltinSchema?: string | undefined;
  readonly maxFileLines?: boolean | undefined;
  readonly maxFileLinesMode?: StaticAnalysisMode | undefined;
  readonly policyRatchets?: boolean | undefined;
  readonly workflowPolicies?: "advisory" | "enforcing" | undefined;
  readonly policyRatchetsMode?: StaticAnalysisMode | undefined;
  readonly osvScanner?: boolean | undefined;
  readonly osvScannerMode?: StaticAnalysisMode | undefined;
  readonly biome?: boolean | undefined;
  readonly biomeMode?: StaticAnalysisMode | undefined;
  readonly biomeIncludePlugins?: boolean | undefined;
  readonly ruff?: boolean | undefined;
  readonly ruffMode?: StaticAnalysisMode | undefined;
  readonly golangci?: boolean | undefined;
  readonly golangciMode?: StaticAnalysisMode | undefined;
  readonly knip?: boolean | undefined;
  readonly knipMode?: StaticAnalysisMode | undefined;
  readonly vulture?: boolean | undefined;
  readonly vultureMode?: StaticAnalysisMode | undefined;
  readonly astGrep?: boolean | undefined;
  readonly astGrepMode?: StaticAnalysisMode | undefined;
  readonly ty?: boolean | undefined;
  readonly tyMode?: StaticAnalysisMode | undefined;
  readonly hadolint?: boolean | undefined;
  readonly hadolintMode?: StaticAnalysisMode | undefined;
  readonly yamllint?: boolean | undefined;
  readonly yamllintMode?: StaticAnalysisMode | undefined;
  readonly tombi?: boolean | undefined;
  readonly tombiMode?: StaticAnalysisMode | undefined;
  readonly tsc?: boolean | undefined;
  readonly pyright?: boolean | undefined;
  readonly shfmt?: boolean | undefined;
  readonly psscriptanalyzer?: boolean | undefined;
  readonly dotnetFormat?: boolean | undefined;
  readonly commentLintScope?: "diff" | "repo" | undefined;
  readonly commentLintMaxFindings?: string | number | undefined;
}

export type CodeqlLanguage = "actions" | "csharp" | "go" | "javascript-typescript" | "python";

export interface CodeqlChecksConfig {
  readonly languages?: readonly CodeqlLanguage[] | undefined;
  readonly minRateLimitRemaining?: number | undefined;
  readonly maxAgeDays?: number | undefined;
}

export type PrContractDraftPolicy = "allow" | "refuse";
export type PrContractTitleMode = "enforce" | "off";
export type PrContractLinkageMode = "advisory" | "enforce" | "off";

export interface PrContractChecksConfig {
  readonly draft?: PrContractDraftPolicy | undefined;
  readonly exemptAuthors?: readonly string[] | undefined;
  readonly enforceHoldLabel?: boolean | undefined;
  readonly allowForks?: boolean | undefined;
  readonly holdLabel?: string | undefined;
  readonly titleMode?: PrContractTitleMode | undefined;
  readonly types?: readonly string[] | undefined;
  readonly requireScope?: boolean | undefined;
  readonly doNotMergeLabel?: string | undefined;
  readonly linkageLabel?: string | undefined;
  readonly linkageMode?: PrContractLinkageMode | undefined;
  readonly issueRefPattern?: string | undefined;
  readonly prTemplatePath?: string | undefined;
  readonly rateLimitWaitSeconds?: number | undefined;
  readonly ownerApprovalPaths?: readonly string[] | undefined;
}
