import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { NmgLayerConfig } from "../../scheduler/config/capability-config.ts";
import { DEFAULT_EXPLICIT_SEARCH_LIMIT } from "../../surface/explicit-search-page.ts";
import type { SearchPresentationOrder } from "./memory-http-service.ts";
import { isJsonObject, type JsonObject } from "./memory-http-protocol.ts";
import { resolveEffectiveNmgConfig } from "../../scheduler/config/runtime-config.ts";
import { parseImageS3 } from "./image-objects.ts";

export interface LocalMemoryHttpConfig {
  host: string;
  port: number;
  databasePath: string;
  imageS3?: ReturnType<typeof parseImageS3>;
  apiKey?: string;
  adminKey?: string;
  defaultTopK: number;
  maxRequestBytes: number;
  searchPreviewCodePoints?: number;
  focusSearchPreview?: boolean;
  searchMaxCharacters?: number;
  searchLengthExponent?: number;
  searchBudgetAdmission?: "statement" | "rendered" | "body";
  preprocessMessages?: boolean;
  sortResultsByTime?: boolean;
  presentationOrder?: SearchPresentationOrder;
  /** Optional Tier-3 cross-session tail inside single-shot HTTP search. */
  associativeTail?: boolean;
  /** Optional L2 adapter overrides layered over shared L1 config. */
  l2Overrides?: NmgLayerConfig;
  effectiveConfigIdentity?: string;
}

const MAX_LOCAL_REQUEST_BYTES = 48 * 1024 * 1024;

function optionalIntegerOption(
  config: JsonObject,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

function optionalBooleanOption(config: JsonObject, key: string): boolean | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function integerOption(
  config: JsonObject,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = config[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

export async function readLocalMemoryHttpConfig(path: string): Promise<LocalMemoryHttpConfig> {
  return parseLocalMemoryHttpConfig(JSON.parse(await readFile(path, "utf8")), path);
}

function searchBudgetAdmission(config: JsonObject): LocalMemoryHttpConfig["searchBudgetAdmission"] {
  const value = config.searchBudgetAdmission;
  if (value === undefined || value === "statement" || value === "rendered" || value === "body")
    return value;
  throw new Error("searchBudgetAdmission must be statement, rendered or body");
}

function optionalPresentationOrder(config: JsonObject): SearchPresentationOrder | undefined {
  const value = config.presentationOrder;
  if (
    value === undefined ||
    value === "relevance" ||
    value === "chronological" ||
    value === "session-chronological"
  )
    return value;
  throw new Error("presentationOrder must be relevance, chronological or session-chronological");
}

function parseHttpOptionalOptions(config: JsonObject): Partial<LocalMemoryHttpConfig> {
  const searchPreviewCodePoints = optionalIntegerOption(
    config,
    "searchPreviewCodePoints",
    0,
    100_000,
  );
  const searchMaxCharacters = optionalIntegerOption(config, "searchMaxCharacters", 256, 1_000_000);
  const exponent = config.searchLengthExponent;
  const admission = searchBudgetAdmission(config);
  if (
    exponent !== undefined &&
    (typeof exponent !== "number" || !Number.isFinite(exponent) || exponent < 0 || exponent > 2)
  )
    throw new Error("searchLengthExponent must be a finite number between 0 and 2");
  const focusSearchPreview = optionalBooleanOption(config, "focusSearchPreview");
  const preprocessMessages = optionalBooleanOption(config, "preprocessMessages");
  const sortResultsByTime = optionalBooleanOption(config, "sortResultsByTime");
  const presentationOrder = optionalPresentationOrder(config);
  const associativeTail = optionalBooleanOption(config, "associativeTail");
  return {
    ...(searchPreviewCodePoints !== undefined ? { searchPreviewCodePoints } : {}),
    ...(searchMaxCharacters !== undefined ? { searchMaxCharacters } : {}),
    ...(exponent !== undefined ? { searchLengthExponent: exponent } : {}),
    ...(admission !== undefined ? { searchBudgetAdmission: admission } : {}),
    ...(focusSearchPreview !== undefined ? { focusSearchPreview } : {}),
    ...(preprocessMessages !== undefined ? { preprocessMessages } : {}),
    ...(sortResultsByTime !== undefined ? { sortResultsByTime } : {}),
    ...(presentationOrder !== undefined ? { presentationOrder } : {}),
    ...(associativeTail !== undefined ? { associativeTail } : {}),
  };
}

export function isLoopbackHost(host: string) {
  return ["127.0.0.1", "::1", "localhost"].includes(host);
}

function listenerConfig(config: JsonObject, env: NodeJS.ProcessEnv) {
  const host = config.host ?? "127.0.0.1";
  if (typeof host !== "string" || !host.trim()) throw new Error("host must be a nonempty string");
  const apiKey = configuredApiKey(config.apiKeyEnv, env);
  if (!apiKey && !isLoopbackHost(host))
    throw new Error("apiKeyEnv is required for a non-loopback HTTP listener");

  const adminKey = configuredApiKey(config.adminKeyEnv, env, "adminKeyEnv");
  if (adminKey && !isLoopbackHost(host))
    throw new Error("adminKeyEnv requires a loopback HTTP listener");
  if (adminKey && adminKey === apiKey)
    throw new Error("adminKeyEnv must use a different key from apiKeyEnv");

  return { host, apiKey, ...(adminKey ? { adminKey } : {}) };
}

export function parseLocalMemoryHttpConfig(
  config: unknown,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalMemoryHttpConfig {
  if (!isJsonObject(config)) throw new Error("HTTP config must be a JSON object");
  const allowed = [
    "host",
    "port",
    "databasePath",
    "imageS3",
    "apiKeyEnv",
    "adminKeyEnv",
    "defaultTopK",
    "maxRequestBytes",
    "focusSearchPreview",
    "searchPreviewCodePoints",
    "searchMaxCharacters",
    "searchLengthExponent",
    "searchBudgetAdmission",
    "preprocessMessages",
    "sortResultsByTime",
    "presentationOrder",
    "associativeTail",
    "bindings",
    "runtime",
    "allowAlgorithmicOverrides",
    "allowedAlgorithmicVariants",
  ];
  const unknown = Object.keys(config).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`Unknown HTTP configuration field: ${unknown}`);
  if (typeof config.databasePath !== "string" || !config.databasePath.trim())
    throw new Error("databasePath must name a file-backed SQLite database");
  const listener = listenerConfig(config, env);
  const l2Overrides = extractHttpL2Overrides(config);
  const resolved = resolveEffectiveNmgConfig({
    l2: l2Overrides,
    l2Source: path,
    environment: env,
    dataDir: dirname(resolve(dirname(path), config.databasePath)),
  });

  const result: LocalMemoryHttpConfig = {
    ...listener,
    databasePath: resolve(dirname(path), config.databasePath),
    ...(config.imageS3 === undefined ? {} : { imageS3: parseImageS3(config.imageS3) }),
    port: integerOption(config, "port", 8787, 0, 65535),
    defaultTopK: integerOption(config, "defaultTopK", DEFAULT_EXPLICIT_SEARCH_LIMIT, 1, 100),
    maxRequestBytes: integerOption(
      config,
      "maxRequestBytes",
      MAX_LOCAL_REQUEST_BYTES,
      1,
      MAX_LOCAL_REQUEST_BYTES,
    ),
    ...parseHttpOptionalOptions(config),
    ...(l2Overrides ? { l2Overrides } : {}),
  };
  Object.defineProperty(result, "effectiveConfigIdentity", {
    value: resolved.resultIdentityHash,
    enumerable: false,
    configurable: true,
  });
  return result;
}

function extractHttpL2Overrides(config: JsonObject): NmgLayerConfig | undefined {
  const hasLayerFields =
    config.bindings !== undefined ||
    config.runtime !== undefined ||
    config.allowAlgorithmicOverrides !== undefined ||
    config.allowedAlgorithmicVariants !== undefined;
  if (!hasLayerFields) return undefined;
  if (config.runtime !== undefined && !isJsonObject(config.runtime)) {
    throw new Error("runtime configuration must be an object");
  }
  if (config.bindings !== undefined && !isJsonObject(config.bindings)) {
    throw new Error("bindings configuration must be an object");
  }
  return {
    ...(isJsonObject(config.bindings)
      ? { bindings: config.bindings as NmgLayerConfig["bindings"] }
      : {}),
    ...(isJsonObject(config.runtime)
      ? { runtime: config.runtime as NmgLayerConfig["runtime"] }
      : {}),
    ...(typeof config.allowAlgorithmicOverrides === "boolean"
      ? { allowAlgorithmicOverrides: config.allowAlgorithmicOverrides }
      : {}),
    ...(Array.isArray(config.allowedAlgorithmicVariants)
      ? { allowedAlgorithmicVariants: config.allowedAlgorithmicVariants.map(String) }
      : {}),
  };
}

function configuredApiKey(
  name: unknown,
  env: NodeJS.ProcessEnv,
  field = "apiKeyEnv",
): string | undefined {
  if (name === undefined) return;
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
    throw new Error(`${field} must be an environment variable name`);
  const key = env[name];
  if (!key?.trim()) throw new Error(`HTTP API key environment variable is empty: ${name}`);
  return key;
}
