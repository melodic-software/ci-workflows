import type {
  AgentProviderId,
  BrokerGrant,
  CapabilityTier,
  EffectKind,
  ProviderTierRouting,
  RejectionCode,
  ResolvedFactoryConfig,
  ResolvedGrant,
} from "../../shared/types.js";

export type VirtualFiles =
  | Readonly<Record<string, string>>
  | ReadonlyMap<string, string>;

export declare const DEFAULT_CONFIG_PATH: ".factory.json";
export declare const DEFAULT_FACTORY_CONFIG: ResolvedFactoryConfig;
export declare const DEFAULT_GRANTS_BY_EFFECT: Readonly<
  Record<EffectKind, BrokerGrant>
>;
export declare const DEFAULT_TRUSTED_REVIEWER_BOTS: readonly string[];

export declare class ConfigValidationError extends Error {
  constructor(message: string);
}

export declare class Rejection extends Error {
  readonly code: RejectionCode;
  constructor(code: RejectionCode, message: string);
}

export declare function validateGrantSpec(
  raw: unknown,
  field: string,
): BrokerGrant;

export interface VerifierPromotionRecord {
  readonly stage: string;
  readonly fromModel: string;
  readonly fromTier: CapabilityTier;
  readonly toModel: string;
  readonly toTier: CapabilityTier;
  readonly reason: string;
}

export declare function loadConfig(
  files: VirtualFiles,
  options?: {
    readonly configPath?: string;
    readonly promoteStaleVerifiers?: boolean;
    readonly onVerifierPromotion?: (promotion: VerifierPromotionRecord) => void;
  },
): ResolvedFactoryConfig;

export declare function resolveGrant(
  files: VirtualFiles,
  request: {
    readonly lane: string;
    readonly activity: string;
    readonly configPath?: string;
  },
): ResolvedGrant;

export declare const ROUTING_RUBRIC_REF: string;
export declare const CAPABILITY_TIERS: Readonly<{
  readonly frontier: "best";
  readonly strong: "opus";
  readonly fast: "sonnet";
}>;
export declare const CAPABILITY_TIER_RANK: Readonly<
  Record<CapabilityTier, number>
>;
export declare const EFFORT_ESCALATION: Readonly<{
  readonly workerStart: "medium";
  readonly onFailure: "high";
}>;
export declare const DEFAULT_CLAUDE_STAGE_MODELS: Readonly<
  Record<string, string>
>;
export interface ResolveTierForAdapterInput {
  readonly adapter: AgentProviderId;
  readonly tier: CapabilityTier;
  readonly explicitModel?: string | undefined;
  readonly defaultEffort?: string | undefined;
  readonly explicitEffort?: string | undefined;
  readonly dispatch?: boolean | undefined;
}
export interface ResolvedTierRouting {
  readonly adapter: AgentProviderId;
  readonly tier: CapabilityTier;
  readonly model: string;
  readonly dispatchModel: string;
  readonly effort: string;
  readonly supportsEffortFlag: boolean;
}
export declare const PROVIDER_TIER_ROUTING: Readonly<
  Record<AgentProviderId, ProviderTierRouting>
>;
export declare function isForbiddenHaikuModel(model: string): boolean;
export declare function isClaudeModelIdentifier(model: string): boolean;
export declare function resolveClaudeCapabilityTier(
  model: string,
): CapabilityTier | null;
export declare function validateAdapterModelCompatibility(
  adapter: AgentProviderId,
  model: string,
  fieldLabel: string,
): string | null;
export declare function promoteStaleVerifiers(
  defaultAdapter: AgentProviderId,
  stageConfigs: Readonly<Record<string, unknown>>,
  stageToggles?: Readonly<Record<string, { readonly enabled: boolean }>>,
): Readonly<{
  readonly stages: Readonly<Record<string, unknown>>;
  readonly promotions: readonly VerifierPromotionRecord[];
}>;
export declare function resolveTierForAdapter(
  params: ResolveTierForAdapterInput,
): ResolvedTierRouting;
