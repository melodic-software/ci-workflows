import type {
  BrokerGrant,
  EffectKind,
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

export declare function loadConfig(
  files: VirtualFiles,
  options?: { readonly configPath?: string },
): ResolvedFactoryConfig;

export declare function resolveGrant(
  files: VirtualFiles,
  request: {
    readonly lane: string;
    readonly activity: string;
    readonly configPath?: string;
  },
): ResolvedGrant;
