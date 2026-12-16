/**
 * config-loader.ts
 * Loads and merges global + project-level config; validates rules; fills
 * auto placeholders for literal rules; provides hot-reload subscription.
 *
 * Regex rules (type: "regex") are skipped here — their real values aren't
 * known until runtime, so masker.ts generates their placeholders lazily.
 */

import { chmod, link, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync, type FSWatcher } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { generatePlaceholder } from "../core/placeholder-gen.ts";
import { isRegexRule, MAX_COLLISION_ATTEMPTS, type MaskingRule, type PreserveStructure } from "../core/masker.ts";
import { effectiveScope, type EffectiveScope, type RestoreScope, type ScopeMode, type RefuseAction } from "../core/restore-scope.ts";
export type { ScopeMode, RefuseAction };
import { analyzeRegexSafety } from "../core/regex-safety.ts";
import { isCommonSemanticValue } from "../core/common-semantic-terms.ts";
import { watchConfigPaths } from "./config-watcher.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

/** Allowlist entry in its normalized runtime form. A bare config string is
 *  equivalent to `{ text }` (case-sensitive matching). */
export interface AllowlistEntry {
  text: string;
  /** Omitted/true = case-sensitive matching; false = case-insensitive. */
  caseSensitive?: boolean;
}

export interface MaskingOptions {
  /** Whether to show masking status in the bottom status bar (default true) */
  showStatusBar: boolean;
  /** Whether to append model guidance to the system prompt establishing the
   *  behavioral contract for masked values (default false). Placeholder
   *  disclosure requires this option; the loader auto-enables it otherwise. */
  systemPromptGuidance: boolean;
  /// Placeholder-disclosure master mode (default false):
  ///  - true      → all eligible literal rules are disclosed; rule-level
  ///                `disclosePlaceholder` values are paused (kept dormant)
  ///  - false     → nothing is disclosed; rule-level values are paused
  ///  - "per-rule" → each rule's `disclosePlaceholder` decides; rules that
  ///                never set it are not disclosed
  disclosePlaceholders: boolean | "per-rule";
  /** Persist model-input history snapshots and the session key in the Pi
   *  session so /masking-history survives restart (default true). */
  persistHistory: boolean;
  /** Seconds an approval prompt (`onRefuse: "ask"`) waits for an answer
   *  before it is treated as a decline (default 300). An unattended agent
   *  otherwise hangs on the dialog indefinitely while looking busy;
   *  0 waits forever. Global-level. */
  approvalTimeoutSec: number;
  /** Exact literal values that are never masked, regardless of which rule
   *  would otherwise match them (default []). Each entry carries its own
   *  case-sensitivity flag. Global and project lists merge by union,
   *  project entries first. */
  allowlist: AllowlistEntry[];
  /** Global trusted destinations for scoped restoration: merged (union)
   *  into every rule's restoreScope destinations so e.g. a trusted intranet
   *  or registry mirror needs no per-rule repetition. Entries use the same
   *  dot-anchored syntax as restoreScope destinations. Global-only;
   *  default undefined (= no widening). */
  trustedDestinations?: string[];
  /** Protection for files that hold secret values in plaintext regardless of
   *  any rule's restore decision: the pi sessions directory (transcripts keep
   *  restored values and tool results verbatim) and this extension's own
   *  config file (every rule's `real`). Modeled as a built-in pseudo-rule
   *  ("Session history") with its own scope: default strict + no destinations
   *  = local reads fine, any outbound send of these files is a confirmed
   *  violation. Global-only. */
  persistedSecrets: PersistedSecretsScope;
}

/** Scope of the built-in persisted-secrets protection; see MaskingOptions. */
export interface PersistedSecretsScope {
  /** Master switch (default true — fail closed). */
  enabled: boolean;
  /** Verification strictness for the pseudo-rule (default "strict"). */
  mode: ScopeMode;
  /** Destinations allowed to receive these files. Unified with rule
   *  scopes: absent = Anywhere (no destination checks; the mode still
   *  governs blind sends), [] = never outbound (the default — fail-safe),
   *  a list = only those destinations. Explicit list only —
   *  options.trustedDestinations does NOT widen it: a trusted host may
   *  receive one value, not the whole vault. */
  destinations?: string[];
  /** What happens on a confirmed violation (default "block"; "ask" enables
   *  the four-choice approval dialog and session/save grants). */
  onRefuse: RefuseAction;
}

export const DEFAULT_APPROVAL_TIMEOUT_SEC = 300;

export const DEFAULT_PERSISTED_SECRETS: PersistedSecretsScope = {
  enabled: true,
  mode: "strict",
  destinations: [],
  onRefuse: "block",
};

export interface MaskingConfig {
  enabled: boolean;
  /** Active rules only; kept as the runtime-facing compatibility field. */
  rules: MaskingRule[];
  /** Every valid configured rule, including disabled rules and its source. */
  configuredRules: ConfiguredMaskingRule[];
  options: MaskingOptions;
}

export type ConfigScope = "project" | "global";

export interface ConfiguredMaskingRule {
  /** Expanded runtime rule. Environment values are held only in memory. */
  rule: MaskingRule;
  scope: ConfigScope;
  path: string;
  /** Position in the source file's rules array. */
  sourceIndex: number;
  /** Normalized per-rule state; omitted enabled fields become true. */
  enabled: boolean;
  /** False when the rule is valid but its environment value is unavailable. */
  available: boolean;
  /** Original configuration shape (presets are Builder templates only). */
  sourceKind: "literal" | "regex";
  realFromEnv?: string;
  /** Whether the configured literal replacement is generated or fixed. */
  placeholderMode?: "auto" | "custom";
  /** Materialized restoration scope. Null = no tool-call constraints
   *  (unconditional restoration, backward compatible). */
  effectiveScope: EffectiveScope | null;
  /** Validation warnings specific to this rule (low-entropy, invalid fields, etc.). */
  warnings?: string[];
}

export interface RuleEnabledChange {
  path: string;
  sourceIndex: number;
  id: string;
  enabled: boolean;
}

interface ConfigCommitHooks {
  /** Test seam used to simulate a publish failure after earlier files changed. */
  beforePublish?: (path: string, index: number) => void | Promise<void>;
}

export type RawConfigRule = Record<string, unknown>;

export type RawConfigOptions = Record<string, unknown>;

export type ConfigRuleMutation =
  | { kind: "append"; path: string; rule: RawConfigRule }
  | { kind: "replace"; path: string; sourceIndex: number; id: string; rule: RawConfigRule }
  | { kind: "delete"; path: string; sourceIndex: number; id: string }
  | { kind: "move"; path: string; sourceIndex: number; id: string; targetIndex: number; targetId: string };

export interface RawConfigFile {
  [key: string]: unknown;
  rules: RawConfigRule[];
}

interface PendingConfigWrite {
  path: string;
  content: string;
}

export interface InitialConfigOptions {
  showStatusBar: boolean;
  persistHistory: boolean;
}

export interface InitialConfig {
  $schema: string;
  version: 1;
  enabled: true;
  rules: never[];
  options: {
    showStatusBar: boolean;
    systemPromptGuidance: false;
    disclosePlaceholders: false;
    persistHistory: boolean;
  };
}

export interface LoadResult {
  config: MaskingConfig;
  /** True when the global config still carries the legacy options.caseSensitive
   *  key (the in-memory migration deleted it from the parsed snapshot, so the
   *  flag must be captured at load time). */
  legacyCasePending: boolean;
  /** Non-fatal problems found while reading/validating the config */
  warnings: string[];
  /** Last successfully parsed source data, reused when a watched file is temporarily invalid. */
  snapshot: ConfigSourceSnapshot;
}

export interface ConfigSourceSnapshot {
  global: Partial<MaskingConfig> | null;
  project: Partial<MaskingConfig> | null;
}

export interface PersistentToggleResult {
  /** Undefined means no toggle has been saved; use the config-file value. */
  enabled: boolean | undefined;
  warning?: string;
}

export type { MaskingRule };

// ─── Paths ──────────────────────────────────────────────────────────────────

/** Pi user config root. Can be overridden by PI_CODING_AGENT_DIR. */
const AGENT_CONFIG_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

/** Global config: ~/.pi/agent/pi-data-masking/masking.config.json */
export const GLOBAL_CONFIG_PATH = join(
  AGENT_CONFIG_DIR,
  "pi-data-masking",
  "masking.config.json"
);

/** Pi's session transcript directory: transcripts keep restored values and
 *  tool results verbatim, so the persisted-secrets protection watches it. */
export const SESSIONS_DIR = join(AGENT_CONFIG_DIR, "sessions");

/**
 * User-level switch state. It is intentionally separate from the rule config:
 * the configuration-center setting must survive new sessions and project-level
 * `enabled` settings without rewriting a user's rules.
 */
export const PERSISTENT_TOGGLE_PATH = join(
  AGENT_CONFIG_DIR,
  "pi-data-masking",
  "toggle-state.json"
);

/** Suffix appended to cache-impact notices (both the detailed notification
 *  and the compact /masking header variant). UI highlighting keys off this
 *  exact string, so the two message builders stay in sync through it. */
export const CACHE_IMPACT_HINT = "may cause cache misses";

export const CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/sevten/pi-data-masking/main/src/config/masking.config.schema.json";

/** Project-level config path: <cwd>/.pi/pi-data-masking/masking.config.json */
export function getProjectConfigPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, "pi-data-masking", "masking.config.json");
}

/** Generate a readable ID from a display name and avoid collisions in one file. */
export function generateUniqueRuleId(name: string, existingIds: Iterable<string>): string {
  const used = new Set(existingIds);
  const readable = name
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  const stem = readable || `rule-${randomUUID().slice(0, 8)}`;
  if (!used.has(stem)) return stem;
  let suffix = 2;
  while (used.has(`${stem}-${suffix}`)) suffix++;
  return `${stem}-${suffix}`;
}

/** Build the minimal config written by the /masking configuration center. */
export function buildInitialConfig(
  options: InitialConfigOptions = { showStatusBar: true, persistHistory: true },
): InitialConfig {
  return {
    $schema: CONFIG_SCHEMA_URL,
    version: 1,
    enabled: true,
    rules: [],
    options: {
      showStatusBar: options.showStatusBar,
      systemPromptGuidance: false,
      disclosePlaceholders: false,
      persistHistory: options.persistHistory,
    },
  };
}

/**
 * Atomically publish a new config with user-only permissions. A hard-link is
 * used as the final publish operation so an existing target can never be
 * overwritten, including if another process creates it during the wizard.
 */
/** Add the project config path to .gitignore without duplicating the entry. */
export async function ensureProjectConfigGitignored(cwd: string): Promise<boolean> {
  const ignorePath = join(cwd, ".gitignore");
  const entry = `${CONFIG_DIR_NAME}/pi-data-masking/masking.config.json`;
  let current = "";
  let mode = 0o644;
  try {
    current = await readFile(ignorePath, "utf8");
    mode = (await stat(ignorePath)).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return false;

  const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  const content = `${current}${separator}${entry}\n`;
  const tempPath = `${ignorePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode });
    await chmod(tempPath, mode);
    await rename(tempPath, ignorePath);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
  return true;
}

// ─── Defaults ─────────────────────────────────────────────────────────────

function defaultConfig(): MaskingConfig {
  return {
    enabled: true,
    rules: [],
    configuredRules: [],
    options: {
      showStatusBar: true,
      systemPromptGuidance: false,
      disclosePlaceholders: false,
      persistHistory: true,
      approvalTimeoutSec: DEFAULT_APPROVAL_TIMEOUT_SEC,
      allowlist: [],
      persistedSecrets: { ...DEFAULT_PERSISTED_SECRETS },
    },
  };
}

/** Validate options.persistedSecrets (global config only). Unknown shapes
 *  fall back to the default field-by-field: a partially valid object keeps
 *  its valid fields, a non-object is ignored entirely with a warning. */
function sanitizePersistedSecrets(
  raw: unknown,
  base: PersistedSecretsScope,
  warnings: string[],
): PersistedSecretsScope {
  if (raw === undefined) return base;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("options.persistedSecrets must be an object; the default (enabled, strict, never outbound) was kept");
    return base;
  }
  const next: PersistedSecretsScope = { ...base };
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled === "boolean") next.enabled = obj.enabled;
    else warnings.push("options.persistedSecrets.enabled must be a boolean; the default (true) was kept");
  }
  if (obj.mode !== undefined) {
    if (obj.mode === "strict" || obj.mode === "semi-strict" || obj.mode === "permissive") next.mode = obj.mode;
    else warnings.push("options.persistedSecrets.mode must be \"strict\", \"semi-strict\", or \"permissive\"; the default (\"strict\") was kept");
  }
  if (obj.onRefuse !== undefined) {
    if (obj.onRefuse === "block" || obj.onRefuse === "ask") next.onRefuse = obj.onRefuse;
    else warnings.push("options.persistedSecrets.onRefuse must be \"block\" or \"ask\"; the default (\"block\") was kept");
  }
  if (obj.destinations !== undefined) {
    if (Array.isArray(obj.destinations)) {
      const destinations = obj.destinations.filter((entry) => {
        if (typeof entry === "string" && entry.trim().length > 0 && validDestinationEntry(entry)) return true;
        warnings.push(`options.persistedSecrets.destinations entry ${JSON.stringify(entry)} is not a valid destination (expected a domain, "*.host", intranet wildcard like "10.0.*", or IP literal) and was dropped`);
        return false;
      }) as string[];
      next.destinations = destinations;
    } else {
      warnings.push("options.persistedSecrets.destinations must be an array of destination entries and was ignored");
    }
  } else {
    // Key absent in a user-provided persistedSecrets object = the unified
    // "Anywhere" (no destination checks; the mode still governs blind
    // sends). Only the fully-absent object keeps the safe Never default.
    next.destinations = undefined;
  }
  return next;
}

// ─── File reading ───────────────────────────────────────────────────────────

interface ReadJsonResult {
  /** Parsed data; null when the file doesn't exist */
  data: Partial<MaskingConfig> | null;
  /** Set when the file exists but can't be read or parsed */
  error: string | null;
}

async function tryReadJson(path: string): Promise<ReadJsonResult> {
  try {
    const raw = await readFile(path, "utf8");
    return { data: JSON.parse(raw) as Partial<MaskingConfig>, error: null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { data: null, error: null };
    }
    return { data: null, error: `Failed to read/parse ${path}: ${(err as Error).message}` };
  }
}

/** Read the user-level override written by the /masking configuration center. */
export async function loadPersistentToggle(
  path = PERSISTENT_TOGGLE_PATH
): Promise<PersistentToggleResult> {
  try {
    const raw = await readFile(path, "utf8");
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object" || typeof (data as { enabled?: unknown }).enabled !== "boolean") {
      return { enabled: undefined, warning: `Ignoring invalid persistent toggle state at ${path}` };
    }
    return { enabled: (data as { enabled: boolean }).enabled };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { enabled: undefined };
    return { enabled: undefined, warning: `Failed to read persistent toggle state at ${path}: ${(err as Error).message}` };
  }
}

/** Persist the user-controlled enabled state atomically and with user-only permissions. */
export async function savePersistentToggle(
  enabled: boolean,
  path = PERSISTENT_TOGGLE_PATH
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify({ enabled }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, path);
}

// ─── Merge logic ──────────────────────────────────────────────────────────

/**
 * Merge strategy:
 *  - rules: project-level rules first (higher priority), global rules appended after
 *  - options: global only. Settings are user preferences, not project data;
 *    project-level options are ignored with a warning at load time.
 *  - enabled: project-level value wins if explicitly set, otherwise falls back to global
 */
function mergeConfigs(
  global: Partial<MaskingConfig> | null,
  project: Partial<MaskingConfig> | null
): MaskingConfig {
  const base = defaultConfig();

  const enabled =
    project?.enabled ?? global?.enabled ?? base.enabled;

  const options: MaskingOptions = {
    ...base.options,
    ...(global?.options ?? {}),
  };
  return { enabled, rules: [], configuredRules: [], options };
}

/**
 * Allowlist validation (global config only). Entries are `string` (stored
 * case-sensitive) or `{ text, caseSensitive }`; bare strings are normalized
 * to objects. Exact duplicates (same text and case mode) are dropped;
 * invalid or empty entries are dropped with a warning.
 */
function sanitizeAllowlist(
  globalRaw: unknown,
  warnings: string[],
): AllowlistEntry[] {
  if (globalRaw === undefined) return [];
  if (!Array.isArray(globalRaw)) {
    warnings.push("options.allowlist is not an array; its entries were ignored");
    return [];
  }
  const entries: AllowlistEntry[] = [];
  const seen = new Set<string>();
  for (const raw of globalRaw) {
    let entry: AllowlistEntry | null = null;
    if (typeof raw === "string" && raw.length > 0) {
      entry = { text: raw };
    } else if (
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
      && typeof (raw as Record<string, unknown>).text === "string"
      && ((raw as Record<string, unknown>).text as string).length > 0
      && ((raw as Record<string, unknown>).caseSensitive === undefined
        || typeof (raw as Record<string, unknown>).caseSensitive === "boolean")
    ) {
      const record = raw as Record<string, unknown>;
      entry = record.caseSensitive === undefined
        ? { text: record.text as string }
        : { text: record.text as string, caseSensitive: record.caseSensitive as boolean };
    }
    if (entry === null) {
      warnings.push("options.allowlist contains an invalid or empty entry; it was dropped");
      continue;
    }
    const key = `${entry.caseSensitive === false ? "i" : "s"}:${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return entries;
}

// ─── Validation ────────────────────────────────────────────────────────────

/**
 * Validate raw rule entries. Invalid rules are skipped (not fatal) and a
 * warning is produced for each, so a typo in one rule never disables the
 * whole extension silently.
 */
export function validateConfig(
  rawRules: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { rules: MaskingRule[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!Array.isArray(rawRules)) {
    return { rules: [], warnings: ["config.rules is not an array; all rules were ignored"] };
  }

  const rules: MaskingRule[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawRules) {
    if (raw === null || typeof raw !== "object") {
      warnings.push("A rule entry is not an object and was skipped");
      continue;
    }
    const rule = raw as Record<string, unknown>;
    const id = typeof rule.id === "string" ? rule.id : "";
    if (!id) {
      warnings.push("A rule entry is missing a non-empty 'id' and was skipped");
      continue;
    }
    if (seenIds.has(id)) {
      warnings.push(`Rule [${id}] duplicates an earlier ID in the same config and was skipped`);
      continue;
    }
    seenIds.add(id);
    if (rule.enabled !== undefined && typeof rule.enabled !== "boolean") {
      warnings.push(`Rule [${id}] has invalid 'enabled' (must be a boolean) and was skipped`);
      continue;
    }
    if (rule.name !== undefined && (typeof rule.name !== "string" || rule.name.trim().length === 0)) {
      warnings.push(`Rule [${id}] has invalid 'name' (must be a non-empty string) and was skipped`);
      continue;
    }

    let preserveStructure: PreserveStructure | undefined;
    if (rule.preserveStructure !== undefined) {
      if (!rule.preserveStructure || typeof rule.preserveStructure !== "object" || Array.isArray(rule.preserveStructure)) {
        warnings.push(`Rule [${id}] has invalid 'preserveStructure' (must be an object) and was skipped`);
        continue;
      }
      const preserve = rule.preserveStructure as Record<string, unknown>;
      if (
        preserve.keepPrefix !== undefined &&
        typeof preserve.keepPrefix !== "boolean" &&
        !(typeof preserve.keepPrefix === "number" && Number.isInteger(preserve.keepPrefix) && preserve.keepPrefix >= 0)
      ) {
        warnings.push(`Rule [${id}] has invalid 'preserveStructure.keepPrefix' and was skipped`);
        continue;
      }
      if (
        preserve.keepIPv4Octets !== undefined &&
        !(typeof preserve.keepIPv4Octets === "number" && Number.isInteger(preserve.keepIPv4Octets) && preserve.keepIPv4Octets >= 0 && preserve.keepIPv4Octets <= 3)
      ) {
        warnings.push(`Rule [${id}] has invalid 'preserveStructure.keepIPv4Octets' (expected 0-3) and was skipped`);
        continue;
      }
      preserveStructure = rule.preserveStructure as PreserveStructure;
    }

    let restoreScope: RestoreScope | undefined;
    if (rule.restoreScope !== undefined) {
      const parsed = parseRestoreScope(rule.restoreScope, id, warnings);
      if (!parsed) continue;
      restoreScope = parsed;
    }

    if (rule.preset !== undefined) {
      warnings.push(`Rule [${id}] uses 'preset' references, which are no longer supported — add the rule via the Rule Builder (Built-in preset template) to materialize it, and was skipped`);
      continue;
    }

    if (rule.type === "regex") {
      if (
        rule.real !== undefined || rule.realFromEnv !== undefined || rule.placeholder !== undefined ||
        rule.allowCommonPlaceholder !== undefined || rule.disclosePlaceholder !== undefined ||
        rule.caseSensitive !== undefined
      ) {
        const literalOnly = ["real", "realFromEnv", "placeholder", "allowCommonPlaceholder", "disclosePlaceholder", "caseSensitive"]
          .filter((field) => rule[field] !== undefined);
        warnings.push(`Rule [${id}] is regex but also sets literal-only field(s) — ${literalOnly.join(", ")} — and was skipped`);
        continue;
      }
      const pattern = typeof rule.pattern === "string" ? rule.pattern : "";
      if (!pattern) {
        warnings.push(`Rule [${id}] is type "regex" but has no pattern; skipped`);
        continue;
      }
      try {
        const baseFlags = typeof rule.flags === "string" ? rule.flags : "";
        new RegExp(pattern, baseFlags);
      } catch (err) {
        warnings.push(`Rule [${id}] has an invalid regex and was skipped: ${(err as Error).message}`);
        continue;
      }
      // Quality warnings are noise for disabled rules; they re-fire on the
      // next load after the rule is re-enabled.
      if (rule.enabled !== false) {
        for (const issue of analyzeRegexSafety(pattern)) {
          warnings.push(
            `Rule [${id}] regex risk: ${issue.message}. ` +
              `Use a narrower character class, a required separator, or a fixed upper bound`
          );
        }
      }
      if (rule.enabled !== false && rule.lowEntropy !== true) {
        const est = estimateMatchLength(pattern);
        if (est !== null && est.max > 0 && est.max <= 6) {
          warnings.push(
            `Rule [${id}] can only match values of at most ${est.max} character(s) — low entropy; short values also occur as ordinary text, causing false restores. Consider not masking; set "lowEntropy": true to silence`
          );
        }
      }
      rules.push({ ...(raw as MaskingRule), preserveStructure, restoreScope } as MaskingRule);
      continue;
    }

    if (rule.type === undefined || rule.type === "literal") {
      if (rule.pattern !== undefined || rule.flags !== undefined) {
        warnings.push(`Rule [${id}] is literal but also sets a regex-only field and was skipped`);
        continue;
      }
      const hasReal = typeof rule.real === "string" && rule.real.length > 0;
      const hasEnvName = typeof rule.realFromEnv === "string" && rule.realFromEnv.length > 0;
      if (rule.real !== undefined && rule.realFromEnv !== undefined) {
        warnings.push(`Rule [${id}] sets both 'real' and 'realFromEnv' and was skipped`);
        continue;
      }
      if (!hasReal && !hasEnvName) {
        warnings.push(`Rule [${id}] is literal but has no 'real' value or valid 'realFromEnv'; skipped`);
        continue;
      }
      const envName = hasEnvName ? rule.realFromEnv as string : undefined;
      const real = hasReal ? rule.real as string : envName ? env[envName] ?? "" : "";
      if (envName && real.length === 0) {
        if (rule.enabled !== false) {
          warnings.push(`Rule [${id}] environment variable ${JSON.stringify(envName)} is missing or empty; rule is inactive`);
        }
        continue;
      }
      if (rule.enabled !== false && rule.lowEntropy !== true) {
        if (isCommonSemanticValue(real)) {
          warnings.push(
            `Rule [${id}] masks a common semantic value — identical ordinary text cannot be distinguished from it, so replies may contradict themselves or the value may stay unmasked. Consider changing the credential or narrowing the rule; set "lowEntropy": true to silence`
          );
        } else if (real.length < 8) {
          warnings.push(
            `Rule [${id}] masks a ${real.length}-character value — low entropy; short values also occur as ordinary text, causing false restores. Consider not masking; set "lowEntropy": true to silence`
          );
        }
      }
      if (rule.allowCommonPlaceholder !== undefined && typeof rule.allowCommonPlaceholder !== "boolean") {
        warnings.push(`Rule [${id}] has invalid 'allowCommonPlaceholder' (must be a boolean) and was skipped`);
        continue;
      }
      if (rule.caseSensitive !== undefined && typeof rule.caseSensitive !== "boolean") {
        warnings.push(`Rule [${id}] has invalid 'caseSensitive' (must be a boolean) and was skipped`);
        continue;
      }
      if (rule.disclosePlaceholder !== undefined && typeof rule.disclosePlaceholder !== "boolean") {
        warnings.push(`Rule [${id}] has invalid 'disclosePlaceholder' (must be a boolean) and was skipped`);
        continue;
      }
      if (rule.placeholder !== undefined && rule.placeholder !== "auto") {
        if (typeof rule.placeholder !== "string" || rule.placeholder.length === 0) {
          warnings.push(`Rule [${id}] has an invalid placeholder (must be a non-empty string or "auto"); skipped`);
          continue;
        }
        if (rule.enabled !== false && rule.allowCommonPlaceholder !== true && isCommonSemanticValue(rule.placeholder)) {
          warnings.push(
            `Rule [${id}] uses the common semantic value ${JSON.stringify(rule.placeholder)} as a custom placeholder — ` +
              `if the model independently emits the same text, tool arguments may be restored incorrectly. ` +
              `Prefer "auto" or an uncommon placeholder; set "allowCommonPlaceholder": true to silence this warning`
          );
        }
      }
      const resolved: MaskingRule = {
        id,
        name: typeof rule.name === "string" ? rule.name : undefined,
        type: rule.type as "literal" | undefined,
        enabled: rule.enabled as boolean | undefined,
        description: typeof rule.description === "string" ? rule.description : undefined,
        lowEntropy: rule.lowEntropy === true,
        preserveStructure,
        caseSensitive: rule.caseSensitive as boolean | undefined,
        real,
        placeholder: rule.placeholder as string | undefined,
        disclosePlaceholder: rule.disclosePlaceholder as boolean | undefined,
        restoreScope,
      };
      rules.push(resolved);
      continue;
    }

    warnings.push(`Rule [${id}] has unknown type ${JSON.stringify(rule.type)} and was skipped`);
  }
  return { rules, warnings };
}

/**
 * Heuristic: estimate the minimum/maximum number of characters a regex can
 * match. Used to flag patterns that can only match very short (low-entropy)
 * values, which are better left unmasked. Returns null when the pattern
 * can't be analyzed (exotic constructs) — validation already rejected
 * invalid regexes, so this only affects warning coverage, never correctness.
 *
 * Handles: literals, character classes, \d/\w/\s-style escapes, \b anchors,
 * groups (capturing/non-capturing/lookaround), alternation, and quantifiers
 * (?, *, +, {m}, {m,n}, {m,}). Lazy/possessive suffixes don't change length.
 */
function estimateMatchLength(pattern: string): { min: number; max: number } | null {
  const INF = Number.POSITIVE_INFINITY;
  let i = 0;

  function parseAlternation(): { min: number; max: number } {
    let min = INF;
    let max = 0;
    let first = true;
    for (;;) {
      const seg = parseSequence();
      if (first) {
        min = seg.min;
        max = seg.max;
        first = false;
      } else {
        min = Math.min(min, seg.min);
        max = Math.max(max, seg.max);
      }
      if (i >= pattern.length || pattern[i] !== "|") break;
      i++; // consume '|'
    }
    return { min, max };
  }

  function parseSequence(): { min: number; max: number } {
    let min = 0;
    let max = 0;
    while (i < pattern.length && pattern[i] !== "|" && pattern[i] !== ")") {
      const atom = parseAtom();
      if (!atom) break;
      let qmin = 1;
      let qmax = 1;
      if (i < pattern.length) {
        const c = pattern[i];
        if (c === "?") {
          qmin = 0;
          qmax = 1;
          i++;
        } else if (c === "*") {
          qmin = 0;
          qmax = INF;
          i++;
        } else if (c === "+") {
          qmin = 1;
          qmax = INF;
          i++;
        } else if (c === "{") {
          const close = pattern.indexOf("}", i);
          if (close !== -1) {
            const parts = pattern.slice(i + 1, close).split(",").map((s) => s.trim());
            const n = parseInt(parts[0] ?? "", 10);
            if (!Number.isNaN(n)) {
              qmin = n;
              qmax = parts.length > 1 ? (parts[1] === "" ? INF : parseInt(parts[1], 10)) : n;
              i = close + 1;
            }
          }
        }
      }
      // Lazy (?) and possessive (+) suffixes don't change the length
      if (i < pattern.length && (pattern[i] === "?" || pattern[i] === "+")) i++;
      if (atom.max === INF || qmax === INF) max = INF;
      else max += atom.max * qmax;
      min += atom.min * qmin;
    }
    return { min, max };
  }

  function parseAtom(): { min: number; max: number } | null {
    if (i >= pattern.length) return null;
    const c = pattern[i];
    if (c === "(") {
      i++;
      if (i < pattern.length && pattern[i] === "?") {
        const next = pattern[i + 1];
        if (next === ":" || next === "=" || next === "!") i += 2; // (?: (?= (?!
        else if (next === "<") i += 3; // (?<= (?<!
        else {
          // Inline flags like (?i) — skip to the closing paren
          const close = pattern.indexOf(")", i);
          if (close === -1) return null;
          i = close + 1;
          return { min: 0, max: 0 };
        }
      }
      const inner = parseAlternation();
      if (i < pattern.length && pattern[i] === ")") i++;
      return inner;
    }
    if (c === "[") {
      i++;
      if (i < pattern.length && pattern[i] === "^") i++;
      while (i < pattern.length && pattern[i] !== "]") i++;
      if (i < pattern.length) i++;
      return { min: 1, max: 1 };
    }
    if (c === "\\") {
      i += 2;
      const esc = pattern[i - 1];
      if (esc === "b" || esc === "B" || esc === "A" || esc === "z" || esc === "Z" || esc === "G") {
        return { min: 0, max: 0 };
      }
      if (esc === "p" || esc === "P") {
        const close = pattern.indexOf("}", i);
        if (close !== -1) i = close + 1;
        return { min: 1, max: 1 };
      }
      return { min: 1, max: 1 }; // \d \w \s \t ... or an escaped literal
    }
    if (c === ".") {
      i++;
      return { min: 1, max: INF };
    }
    if (c === "^" || c === "$") {
      i++;
      return { min: 0, max: 0 };
    }
    i++; // literal character
    return { min: 1, max: 1 };
  }

  const result = parseAlternation();
  return i < pattern.length ? null : result;
}

// ─── Placeholder filling ────────────────────────────────────────────────────

/**
 * For each literal rule, check its placeholder field:
 *  - missing or "auto" → generate via format-preserving replacement
 *  - explicit value     → use as-is (manual takes precedence)
 *
 * Regex rules (type: "regex") are skipped: they have no fixed real value,
 * so masker.ts generates their placeholders at runtime per match.
 *
 * Collision protection: a used set is seeded with every manual placeholder
 * and every real value, then auto-generated placeholders retry with an
 * incremented attempt counter until they don't collide (bounded retries,
 * mirroring masker.ts's runtime logic). The same real value always reuses
 * the same placeholder, so global + project rules stay consistent.
 */
/**
 * Parse and validate one rule's 'restoreScope'. Returns null (with a
 * warning) on any invalid member — a half-understood scope must never
 * silently loosen enforcement, so the whole rule is skipped.
 */
function parseRestoreScope(
  raw: unknown,
  id: string,
  warnings: string[],
): RestoreScope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`Rule [${id}] has invalid 'restoreScope' (must be an object) and was skipped`);
    return null;
  }
  const record = raw as Record<string, unknown>;
  const known = ["destinations", "tools", "envNames", "mode", "onRefuse"];
  const unknown = Object.keys(record).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    warnings.push(`Rule [${id}] has unknown 'restoreScope' field(s) ${unknown.join(", ")} and was skipped`);
    return null;
  }
  const scope = {} as RestoreScope;

  const stringList = (field: "tools" | "envNames"):
    | { ok: true; value: string[] }
    | { ok: false } => {
    const value = record[field];
    if (value === undefined) return { ok: true, value: undefined as unknown as string[] };
    if (!Array.isArray(value) || value.length === 0 ||
        value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
      warnings.push(`Rule [${id}] has invalid 'restoreScope.${field}' (must be a non-empty array of non-empty strings) and was skipped`);
      return { ok: false };
    }
    return { ok: true, value: [...new Set(value.map((entry) => entry.trim()))] };
  };

  const tools = stringList("tools");
  if (!tools.ok) return null;
  if (tools.value) scope.tools = tools.value;

  const envNames = stringList("envNames");
  if (!envNames.ok) return null;
  if (envNames.value) scope.envNames = envNames.value;

  if (record.destinations !== undefined) {
    const value = record.destinations;
    // An empty array is meaningful: an explicit empty allowlist means the
    // value may never go outbound (local use only). Absent means "no
    // destination restriction".
    if (!Array.isArray(value)) {
      warnings.push(`Rule [${id}] has invalid 'restoreScope.destinations' (must be an array; [] = never restore outbound) and was skipped`);
      return null;
    }
    const entries: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string" || !validDestinationEntry(entry)) {
        warnings.push(`Rule [${id}] has an invalid 'restoreScope.destinations' entry ${JSON.stringify(entry)} and was skipped`);
        return null;
      }
      entries.push(entry.trim().toLowerCase());
    }
    scope.destinations = [...new Set(entries)];
  }

  if (record.mode !== "strict" && record.mode !== "semi-strict" && record.mode !== "permissive") {
    warnings.push(`Rule [${id}] is missing or has an invalid 'restoreScope.mode' (required; must be "strict", "semi-strict" or "permissive") and was skipped`);
    return null;
  }
  scope.mode = record.mode;
  if (record.onRefuse !== "block" && record.onRefuse !== "ask") {
    warnings.push(`Rule [${id}] is missing or has an invalid 'restoreScope.onRefuse' (required; must be "block" or "ask") and was skipped`);
    return null;
  }
  scope.onRefuse = record.onRefuse;
  return scope;
}

/** Syntax check for one destinations entry: a host, a leading-wildcard
 *  intranet pattern (`*.internal.acme.com`), or a trailing-wildcard IP
 *  prefix (`10.0.*`). Wildcards must occupy a whole label. */
function validDestinationEntry(entry: string): boolean {
  const e = entry.trim().toLowerCase().replace(/\.$/, "");
  if (!e || /\s/.test(e)) return false;
  if (e.startsWith("*.")) return !e.slice(2).includes("*") && /^[*.a-z0-9-]+$/.test(e);
  if (e.endsWith(".*")) return !e.slice(0, -2).includes("*") && /^[*.a-z0-9-]+$/.test(e);
  return !e.includes("*") && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(e);
}

function fillPlaceholders(rules: MaskingRule[], sessionKey: Buffer, warnings: string[]): void {
  const used = new Set<string>();
  const seen = new Map<string, string>(); // real → placeholder, for dedup

  // Seed the used set before generating anything so collisions with manual
  // placeholders or with any rule's real value are avoided from the start.
  for (const rule of rules) {
    if (isRegexRule(rule)) continue;
    if (rule.placeholder && rule.placeholder !== "auto") used.add(rule.placeholder);
    if (rule.real) used.add(rule.real);
  }

  for (const rule of rules) {
    if (isRegexRule(rule)) continue;
    if (rule.placeholder && rule.placeholder !== "auto") continue;

    const existing = seen.get(rule.real);
    if (existing !== undefined) {
      rule.placeholder = existing;
      continue;
    }

    let attempt = 0;
    let candidate = generatePlaceholder(rule.real, sessionKey, attempt, rule.preserveStructure);
    while (
      (used.has(candidate) || candidate === rule.real || isCommonSemanticValue(candidate)) &&
      attempt < MAX_COLLISION_ATTEMPTS
    ) {
      attempt++;
      candidate = generatePlaceholder(rule.real, sessionKey, attempt, rule.preserveStructure);
    }
    if (used.has(candidate) || candidate === rule.real || isCommonSemanticValue(candidate)) {
      warnings.push(
        `Rule [${rule.id}]: placeholder still collided or matched a common semantic value after ` +
          `${MAX_COLLISION_ATTEMPTS} retries; accepted as-is`
      );
    }

    rule.placeholder = candidate;
    used.add(candidate);
    seen.set(rule.real, candidate);
  }
}

// ─── Main loader ──────────────────────────────────────────────────────────

/**
 * @param cwd        Current working directory, used to locate project config
 * @param sessionKey Session key, generated by index.ts on session_start and
 *                   passed in unchanged for the whole session (including hot reloads)
 */
export async function loadConfig(
  cwd: string,
  sessionKey: Buffer,
  previous?: ConfigSourceSnapshot,
): Promise<LoadResult> {
  return loadConfigFromPaths(GLOBAL_CONFIG_PATH, getProjectConfigPath(cwd), sessionKey, process.env, previous);
}

/**
 * Load and merge two explicit config paths (used by loadConfig and by tests).
 */
export async function loadConfigFromPaths(
  globalPath: string,
  projectPath: string,
  sessionKey: Buffer,
  env: NodeJS.ProcessEnv = process.env,
  previous?: ConfigSourceSnapshot,
): Promise<LoadResult> {
  const [globalResult, projectResult] = await Promise.all([
    tryReadJson(globalPath),
    tryReadJson(projectPath),
  ]);

  const warnings: string[] = [];
  function resolveSource(
    result: ReadJsonResult,
    scope: ConfigScope,
    previousData: Partial<MaskingConfig> | null | undefined,
  ): Partial<MaskingConfig> | null {
    let problem = result.error;
    if (!problem && result.data !== null) {
      if (typeof result.data !== "object" || Array.isArray(result.data)) {
        problem = `${scope} config root is not an object`;
      } else if (result.data.rules !== undefined && !Array.isArray(result.data.rules)) {
        problem = `${scope} config.rules is not an array`;
      }
    }
    if (!problem) return result.data;
    const canFallback = previousData !== undefined;
    warnings.push(`${problem}${canFallback ? `; continuing with the last valid ${scope} config` : "; its rules were ignored"}`);
    return canFallback ? previousData : null;
  }

  const globalData = resolveSource(globalResult, "global", previous?.global);
  const projectData = resolveSource(projectResult, "project", previous?.project);
  return buildLoadResult(globalData, projectData, globalPath, projectPath, sessionKey, env, warnings);
}

/** Build a candidate runtime config from already-parsed source data without I/O. */
export function loadConfigFromSnapshot(
  cwd: string,
  sessionKey: Buffer,
  snapshot: ConfigSourceSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): LoadResult {
  return buildLoadResult(
    snapshot.global,
    snapshot.project,
    GLOBAL_CONFIG_PATH,
    getProjectConfigPath(cwd),
    sessionKey,
    env,
    [],
  );
}

function buildLoadResult(
  globalData: Partial<MaskingConfig> | null,
  projectData: Partial<MaskingConfig> | null,
  globalPath: string,
  projectPath: string,
  sessionKey: Buffer,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): LoadResult {
  const config = mergeConfigs(globalData, projectData);
  const configuredRules: ConfiguredMaskingRule[] = [];

  // Legacy migration: the former global options.caseSensitive switch was
  // replaced by per-rule / per-allowlist-entry flags. A stored `false` is
  // applied once to every rule and allowlist entry that lacks an explicit
  // value, then dropped from the options object (idempotent across reloads).
  const globalOptionsRaw = globalData?.options as Record<string, unknown> | undefined;
  const legacyCasePending = globalOptionsRaw !== undefined
    && "caseSensitive" in globalOptionsRaw;
  if (globalOptionsRaw && globalOptionsRaw.caseSensitive === false) {
    const rules = Array.isArray(globalData?.rules) ? globalData!.rules : [];
    for (const ruleRaw of rules as unknown[]) {
      // Regex rules have no caseSensitive field: their flags control case
      // sensitivity, so a stored global false cannot map onto them.
      if (ruleRaw !== null && typeof ruleRaw === "object" && !Array.isArray(ruleRaw)
        && (ruleRaw as Record<string, unknown>).type !== "regex"
        && (ruleRaw as Record<string, unknown>).caseSensitive === undefined) {
        (ruleRaw as Record<string, unknown>).caseSensitive = false;
      }
    }
    const list = globalOptionsRaw.allowlist;
    if (Array.isArray(list)) {
      for (let index = 0; index < list.length; index++) {
        const raw = list[index];
        if (typeof raw === "string") {
          list[index] = { text: raw, caseSensitive: false };
        } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)
          && (raw as Record<string, unknown>).caseSensitive === undefined) {
          (raw as Record<string, unknown>).caseSensitive = false;
        }
      }
    }
    delete globalOptionsRaw.caseSensitive;
    // mergeConfigs already copied the raw options into the runtime config;
    // drop the stale key there too.
    delete (config.options as unknown as Record<string, unknown>).caseSensitive;
    warnings.push(
      "outdated caseSensitive option in the global config is still being applied on every load — " +
        "open /masking to fix it automatically.",
    );
  }

  // Options are global-only: a project config carrying an options object is
  // ignored with a warning so stale per-project settings never surprise.
  if (projectData?.options !== undefined
    && typeof projectData.options === "object"
    && !Array.isArray(projectData.options)
    && Object.keys(projectData.options).length > 0) {
    const ignoredFields = Object.keys(projectData.options).join(", ");
    warnings.push(
      `project-level options are ignored (${ignoredFields}); settings are global-level, configure them in /masking`,
    );
  }

  // Allowlist: global entries only, with per-entry validation.
  config.options.allowlist = sanitizeAllowlist(
    (globalData?.options as Record<string, unknown> | undefined)?.allowlist,
    warnings,
  );

  // Approval timeout: global only. A non-positive number means "wait
  // forever"; anything invalid keeps the default.
  const timeoutRaw = (globalData?.options as Record<string, unknown> | undefined)?.approvalTimeoutSec;
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 0) {
      config.options.approvalTimeoutSec = Math.floor(timeoutRaw);
    } else {
      config.options.approvalTimeoutSec = DEFAULT_APPROVAL_TIMEOUT_SEC;
      warnings.push(`options.approvalTimeoutSec must be a non-negative number of seconds (0 = wait forever); the default (${DEFAULT_APPROVAL_TIMEOUT_SEC}) was kept`);
    }
  }

  // Trusted destinations: global entries only, same entry syntax as
  // restoreScope destinations; invalid entries are dropped with a warning.
  const trustedRaw = (globalData?.options as Record<string, unknown> | undefined)?.trustedDestinations;
  if (trustedRaw !== undefined) {
    if (Array.isArray(trustedRaw)) {
      const trusted = trustedRaw.filter((entry) => {
        if (typeof entry === "string" && entry.trim().length > 0 && validDestinationEntry(entry)) return true;
        warnings.push(`options.trustedDestinations entry ${JSON.stringify(entry)} is not a valid destination (expected a domain, "*.host", intranet wildcard like "10.0.*", or IP literal) and was dropped`);
        return false;
      }) as string[];
      if (trusted.length > 0) config.options.trustedDestinations = trusted;
    } else {
      warnings.push("options.trustedDestinations must be an array of destination entries and was ignored");
    }
  }

  // Persisted-secrets protection (sessions transcripts + this config file):
  // global entries only, field-by-field validation with defaults kept. The
  // base is the built-in default — the merged options object may already
  // carry raw unvalidated values from the file.
  config.options.persistedSecrets = sanitizePersistedSecrets(
    (globalData?.options as Record<string, unknown> | undefined)?.persistedSecrets,
    { ...DEFAULT_PERSISTED_SECRETS },
    warnings,
  );

  // Switch coupling: disclosure requires the model guidance. The intent to
  // disclose is clear, so the loader auto-corrects instead of erroring.
  if (config.options.disclosePlaceholders !== false && !config.options.systemPromptGuidance) {
    config.options.systemPromptGuidance = true;
    warnings.push(
      "options.disclosePlaceholders is enabled, so systemPromptGuidance was enabled automatically; " +
        "placeholder disclosure is only meaningful inside the model guidance"
    );
  }

  function collect(
    data: Partial<MaskingConfig> | null,
    scope: ConfigScope,
    path: string,
  ): void {
    if (!Array.isArray(data?.rules)) return;
    const seenIds = new Set<string>();
    data.rules.forEach((raw, sourceIndex) => {
      const rawRecord = raw as unknown as Record<string, unknown>;
      const rawId = typeof rawRecord?.id === "string" ? rawRecord.id : undefined;
      if (rawId && seenIds.has(rawId)) {
        warnings.push(
          `${scope} Rule [${rawId}] duplicates an earlier ID in the same config and was skipped` +
            `${rawRecord.enabled === false ? " (rule is currently disabled)" : ""}`,
        );
        return;
      }
      if (rawId) seenIds.add(rawId);

      const validated = validateConfig([raw], env);
      const ruleWarnings = validated.warnings.map(
        (warning) => `${scope} ${warning}${rawRecord.enabled === false ? " (rule is currently disabled)" : ""}`,
      );
      warnings.push(...ruleWarnings);
      const realFromEnv = typeof rawRecord.realFromEnv === "string" ? rawRecord.realFromEnv : undefined;
      let rule = validated.rules[0];
      let available = true;
      // A structurally valid env-backed rule remains visible/configurable even
      // when its current process value is unavailable. Probe with an internal
      // non-secret value to distinguish this case from other validation errors.
      if (!rule && realFromEnv && !(env[realFromEnv]?.length)) {
        const probed = validateConfig([raw], { [realFromEnv]: "masking-environment-probe-value" });
        rule = probed.rules[0];
        if (rule && !isRegexRule(rule)) {
          rule = { ...rule, real: "", placeholder: rawRecord.placeholder as string | undefined };
          available = false;
        }
      }
      if (!rule) return;
      const sourceKind: "literal" | "regex" = isRegexRule(rule) ? "regex" : "literal";
      configuredRules.push({
        rule,
        scope,
        path,
        sourceIndex,
        enabled: rule.enabled !== false,
        available,
        sourceKind,
        realFromEnv,
        effectiveScope: effectiveScope({
          scope: rule.restoreScope,
          realFromEnv,
          trustedDestinations: config.options.trustedDestinations,
        }),
        placeholderMode: !isRegexRule(rule)
          ? typeof rawRecord.placeholder === "string" && rawRecord.placeholder !== "auto"
            ? "custom"
            : "auto"
          : undefined,
        warnings: ruleWarnings.length > 0 ? ruleWarnings : undefined,
      });
    });
  }

  // Preserve the established priority: project rules before global rules.
  collect(projectData, "project", projectPath);
  collect(globalData, "global", globalPath);

  config.configuredRules = configuredRules;
  config.rules = configuredRules
    .filter((configured) => configured.enabled && configured.available)
    .map((configured) => configured.rule);

  // Disabled rules must not reserve or generate placeholders.
  fillPlaceholders(config.rules, sessionKey, warnings);
  return {
    config,
    legacyCasePending,
    warnings,
    snapshot: { global: globalData, project: projectData },
  };
}

export interface ConfigChangePreview {
  warnings: string[];
  sources: Array<{ path: string; data: RawConfigFile }>;
}

/** Prepare per-rule enabled changes in memory without writing any file. */
export async function previewRuleEnabledChanges(changes: RuleEnabledChange[]): Promise<ConfigChangePreview> {
  const byPath = new Map<string, RuleEnabledChange[]>();
  for (const change of changes) {
    const group = byPath.get(change.path) ?? [];
    group.push(change);
    byPath.set(change.path, group);
  }

  const sources: ConfigChangePreview["sources"] = [];
  for (const [path, pathChanges] of byPath) {
    const data = await readRawConfigFile(path);
    for (const change of pathChanges) {
      const candidate = data.rules[change.sourceIndex];
      if (!candidate || typeof candidate !== "object") {
        throw new Error(`Cannot update rule [${change.id}] in ${path}: source position changed`);
      }
      const candidateId = (candidate as { id?: unknown }).id;
      if (candidateId !== change.id) {
        throw new Error(`Cannot update rule [${change.id}] in ${path}: source position now contains ${JSON.stringify(candidateId)}`);
      }
      (candidate as { enabled?: boolean }).enabled = change.enabled;
    }
    sources.push({ path, data });
  }
  return { warnings: [], sources };
}

/**
 * Atomically persist one or more per-rule enabled changes. All targets are
 * parsed and checked before any file is written. A temp file with mode 0600
 * is then renamed over each source config.
 */
export async function saveRuleEnabledChanges(changes: RuleEnabledChange[]): Promise<void> {
  if (changes.length === 0) return;
  const preview = await previewRuleEnabledChanges(changes);
  await publishConfigWrites(preview.sources.map(({ path, data }) => ({
    path,
    content: `${JSON.stringify(data, null, 2)}\n`,
  })));
}

/**
 * Publish prepared config contents with rollback across every affected file.
 * Each original is hard-linked to a private backup before the first rename;
 * if any later publish/chmod fails, already-published paths are restored in
 * reverse order. This provides all-or-nothing behavior for ordinary I/O
 * failures while keeping every individual replacement atomic.
 */
async function publishConfigWrites(
  writes: readonly PendingConfigWrite[],
  hooks: ConfigCommitHooks = {},
): Promise<void> {
  const nonce = `${process.pid}.${Date.now()}.${randomUUID()}`;
  const prepared = writes.map((write, index) => ({
    ...write,
    tempPath: `${write.path}.${nonce}.${index}.tmp`,
    backupPath: `${write.path}.${nonce}.${index}.bak`,
  }));
  const backups = new Set<string>();
  const published: typeof prepared = [];
  try {
    for (const item of prepared) {
      await mkdir(dirname(item.path), { recursive: true });
      await writeFile(item.tempPath, item.content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await chmod(item.tempPath, 0o600);
    }
    for (const item of prepared) {
      try {
        await link(item.path, item.backupPath);
        backups.add(item.backupPath);
      } catch (err) {
        // A brand-new config file has nothing to back up.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      await hooks.beforePublish?.(item.path, index);
      await rename(item.tempPath, item.path);
      published.push(item);
      await chmod(item.path, 0o600);
    }
  } catch (err) {
    const rollbackErrors: string[] = [];
    const failedRollbackBackups = new Set<string>();
    for (const item of [...published].reverse()) {
      try {
        await rename(item.backupPath, item.path);
        backups.delete(item.backupPath);
      } catch (rollbackError) {
        failedRollbackBackups.add(item.backupPath);
        rollbackErrors.push(`${item.path}: ${(rollbackError as Error).message} (backup kept at ${item.backupPath})`);
      }
    }
    await Promise.all(prepared.map(async ({ tempPath }) => {
      try { await unlink(tempPath); } catch { /* Missing or already published. */ }
    }));
    await Promise.all([...backups].filter((backupPath) => !failedRollbackBackups.has(backupPath)).map(async (backupPath) => {
      try { await unlink(backupPath); } catch { /* Preserve the original error. */ }
    }));
    if (rollbackErrors.length > 0) {
      throw new Error(`${(err as Error).message}; rollback also failed: ${rollbackErrors.join("; ")}`);
    }
    throw err;
  }
  await Promise.all([...backups].map(async (backupPath) => {
    try { await unlink(backupPath); } catch { /* A stale backup is safer than reporting a false write failure. */ }
  }));
}

/** Prepare options changes in memory without writing any file. When the
 *  target file does not exist yet (settings are global-only, so the global
 *  config may not exist while a project has rules), start from a minimal
 *  skeleton. */
export async function previewConfigOptionChanges(
  path: string,
  options: Partial<MaskingOptions>,
): Promise<ConfigChangePreview> {
  let data: RawConfigFile;
  try {
    data = await readRawConfigFile(path);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")) throw err;
    data = { rules: [] } as RawConfigFile;
  }
  data.options = { ...(data.options as RawConfigOptions | undefined), ...options };
  return { warnings: [], sources: [{ path, data }] };
}

/**
 * Move the ignored project-level options into the global config, then drop
 * the options object from the project config. Scalars overwrite the global
 * value; `allowlist` entries are appended (union, deduplicated). Both files
 * are published atomically as one change. Returns the migrated field names,
 * or undefined when the project config has no options object.
 */
export async function migrateProjectOptionsToGlobalFiles(
  projectPath: string,
  globalPath: string,
): Promise<string[] | undefined> {
  const projectData = await readRawConfigFile(projectPath);
  const projectOptions = projectData.options as RawConfigOptions | undefined;
  if (!projectOptions || typeof projectOptions !== "object"
    || Array.isArray(projectOptions) || Object.keys(projectOptions).length === 0) {
    return undefined;
  }
  let globalData: RawConfigFile;
  try {
    globalData = await readRawConfigFile(globalPath);
  } catch (err) {
    if (!(err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT")) throw err;
    globalData = { rules: [] } as RawConfigFile;
  }
  const globalOptions = { ...((globalData.options ?? {}) as RawConfigOptions) };
  // Legacy caseSensitive has no global option anymore: apply its value to the
  // project's literal rules and allowlist entries instead of copying it.
  const legacyCaseOff = projectOptions.caseSensitive === false;
  delete globalOptions.caseSensitive;
  if (legacyCaseOff) {
    for (const ruleRaw of projectData.rules) {
      if (ruleRaw !== null && typeof ruleRaw === "object" && !Array.isArray(ruleRaw)
        && (ruleRaw as RawConfigRule).type !== "regex"
        && (ruleRaw as RawConfigRule).caseSensitive === undefined) {
        (ruleRaw as RawConfigRule).caseSensitive = false;
      }
    }
  }
  for (const [key, value] of Object.entries(projectOptions)) {
    if (key === "caseSensitive") continue;
    if (key === "allowlist") {
      const mergeKey = (entry: unknown): string | null => {
        if (typeof entry === "string" && entry.length > 0) return `s:${entry}`;
        if (entry !== null && typeof entry === "object" && !Array.isArray(entry)
          && typeof (entry as Record<string, unknown>).text === "string"
          && ((entry as Record<string, unknown>).text as string).length > 0) {
          return `${(entry as Record<string, unknown>).caseSensitive === false ? "i" : "s"}:${(entry as Record<string, unknown>).text as string}`;
        }
        return null;
      };
      const existing = Array.isArray(globalOptions.allowlist) ? globalOptions.allowlist as unknown[] : [];
      const incoming = Array.isArray(value) ? value as unknown[] : [];
      const merged = [...existing];
      for (const entry of incoming) {
        const entryKey = mergeKey(entry);
        if (entryKey === null) continue;
        if (merged.some((existingEntry) => mergeKey(existingEntry) === entryKey)) continue;
        merged.push(entry);
      }
      // A legacy global false applies to entries without an explicit flag.
      if (legacyCaseOff) {
        for (const entryRaw of merged) {
          if (typeof entryRaw === "string") {
            merged[merged.indexOf(entryRaw)] = { text: entryRaw, caseSensitive: false };
          } else if (entryRaw !== null && typeof entryRaw === "object" && !Array.isArray(entryRaw)
            && (entryRaw as Record<string, unknown>).caseSensitive === undefined) {
            (entryRaw as Record<string, unknown>).caseSensitive = false;
          }
        }
      }
      globalOptions.allowlist = merged;
    } else {
      globalOptions[key] = value;
    }
  }
  globalData.options = globalOptions;
  delete projectData.options;
  await publishConfigWrites([
    { path: globalPath, content: `${JSON.stringify(globalData, null, 2)}\n` },
    { path: projectPath, content: `${JSON.stringify(projectData, null, 2)}\n` },
  ]);
  return Object.keys(projectOptions);
}

/**
 * True when the parsed global config source still carries the legacy
 * options.caseSensitive key (the load-time in-memory migration keeps the
 * file untouched, so the key persists until a repair runs).
 */
export function hasLegacyCaseSensitive(globalData: unknown): boolean {
  const options = (globalData as { options?: unknown } | null | undefined)?.options;
  return options !== null && typeof options === "object" && !Array.isArray(options)
    && "caseSensitive" in (options as Record<string, unknown>);
}

/**
 * Physically repair the legacy global options.caseSensitive key in one
 * config file, matching the load-time in-memory migration semantics:
 *  - the key is deleted;
 *  - a stored `false` is written into every literal rule and allowlist
 *    entry that lacks an explicit caseSensitive;
 *  - a stored `false` also adds "flags": "i" to every regex rule without
 *    explicit flags, preserving the old implicit case-insensitive behavior.
 * Returns the applied change descriptions, or undefined when the file does
 * not exist or has nothing to repair.
 */
export async function repairLegacyCaseSensitiveFile(globalPath: string): Promise<string[] | undefined> {
  let data: RawConfigFile;
  try {
    data = await readRawConfigFile(globalPath);
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const options = data.options as RawConfigOptions | undefined;
  if (!options || typeof options !== "object" || Array.isArray(options) || !("caseSensitive" in options)) {
    return undefined;
  }
  const off = options.caseSensitive === false;
  delete options.caseSensitive;
  const changes = ["removed options.caseSensitive"];
  if (off) {
    let literalRules = 0;
    let regexRules = 0;
    let allowlistEntries = 0;
    for (const ruleRaw of data.rules) {
      if (ruleRaw === null || typeof ruleRaw !== "object" || Array.isArray(ruleRaw)) continue;
      const rule = ruleRaw as RawConfigRule;
      if (rule.type === "regex") {
        if (rule.flags === undefined) {
          rule.flags = "i";
          regexRules++;
        }
      } else if (rule.caseSensitive === undefined) {
        rule.caseSensitive = false;
        literalRules++;
      }
    }
    const list = options.allowlist;
    if (Array.isArray(list)) {
      for (let index = 0; index < list.length; index++) {
        const raw = list[index];
        if (typeof raw === "string") {
          list[index] = { text: raw, caseSensitive: false };
          allowlistEntries++;
        } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)
          && (raw as Record<string, unknown>).caseSensitive === undefined) {
          (raw as Record<string, unknown>).caseSensitive = false;
          allowlistEntries++;
        }
      }
    }
    if (literalRules > 0) changes.push(`set "caseSensitive": false on ${literalRules} literal rule(s)`);
    if (regexRules > 0) changes.push(`added "flags": "i" to ${regexRules} regex rule(s) without flags`);
    if (allowlistEntries > 0) changes.push(`set "caseSensitive": false on ${allowlistEntries} allowlist entry(ies)`);
  }
  await publishConfigWrites([{
    path: globalPath,
    content: `${JSON.stringify(data, null, 2)}\n`,
  }]);
  return changes;
}

/** Atomically persist options changes to one config file. */
export async function saveConfigOptionChanges(
  path: string,
  options: Partial<MaskingOptions>,
): Promise<void> {
  const preview = await previewConfigOptionChanges(path, options);
  await publishConfigWrites(preview.sources.map(({ path, data }) => ({
    path,
    content: `${JSON.stringify(data, null, 2)}\n`,
  })));
}

export function validateRawConfigRule(rule: RawConfigRule): string[] {
  const envName = typeof rule.realFromEnv === "string" ? rule.realFromEnv : undefined;
  const env = envName ? { [envName]: process.env[envName] || "masking-environment-probe-value" } : process.env;
  const validated = validateConfig([rule], env);
  if (validated.rules.length !== 1) {
    throw new Error(validated.warnings.join("; ") || "Rule is invalid");
  }
  const warnings = [...validated.warnings];
  if (rule.enabled !== false && typeof rule.real === "string" && rule.placeholder === rule.real) {
    warnings.push(`Rule [${String(rule.id)}] has placeholder equal to its real value; the rule has no effect`);
  }
  return warnings;
}

/** Read one config as JSON while retaining unknown top-level fields. */
export async function readRawConfigFile(path: string): Promise<RawConfigFile> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot edit ${path}: config root is not an object`);
  }
  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.rules)) {
    throw new Error(`Cannot edit ${path}: config.rules is not an array`);
  }
  return data as RawConfigFile;
}

/** Return a copy safe to display/export; direct literal values are redacted. */
export function redactRawConfigFile(data: RawConfigFile): RawConfigFile {
  return {
    ...data,
    _redactedExport: "Direct literal values were replaced and this export is not a runnable configuration.",
    rules: data.rules.map((rule) => {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) return rule;
      if (typeof rule.real !== "string") return { ...rule };
      return { ...rule, real: "<redacted-literal-value>" };
    }),
  };
}

/** Create a JSON export without overwriting an existing path. */
export async function createJsonFileExclusive(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(tempPath, 0o600);
    await link(tempPath, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`File already exists at ${path}; it was not overwritten`);
    }
    throw err;
  } finally {
    try {
      await unlink(tempPath);
    } catch {
      // Ignore missing temp files.
    }
  }
}

/** Prepare structural mutations in memory for impact preflight. */
export async function previewConfigRuleMutations(
  mutations: readonly ConfigRuleMutation[],
): Promise<ConfigChangePreview> {
  if (mutations.length === 0) return { warnings: [], sources: [] };
  const byPath = new Map<string, ConfigRuleMutation[]>();
  for (const mutation of mutations) {
    const group = byPath.get(mutation.path) ?? [];
    group.push(mutation);
    byPath.set(mutation.path, group);
  }

  const sources: ConfigChangePreview["sources"] = [];
  const warnings: string[] = [];
  for (const [path, pathMutations] of byPath) {
    const data = await readRawConfigFile(path);
    for (const mutation of pathMutations) {
      if (mutation.kind === "append") {
        warnings.push(...validateRawConfigRule(mutation.rule));
        const id = mutation.rule.id;
        if (data.rules.some((candidate) => candidate?.id === id)) {
          throw new Error(`Cannot add rule [${String(id)}] to ${path}: ID already exists`);
        }
        data.rules.push({ ...mutation.rule });
        continue;
      }

      const candidate = data.rules[mutation.sourceIndex];
      if (!candidate || typeof candidate !== "object" || candidate.id !== mutation.id) {
        throw new Error(`Cannot ${mutation.kind} rule [${mutation.id}] in ${path}: source position changed`);
      }
      if (mutation.kind === "replace") {
        warnings.push(...validateRawConfigRule(mutation.rule));
        const nextId = mutation.rule.id;
        if (data.rules.some((other, index) => index !== mutation.sourceIndex && other?.id === nextId)) {
          throw new Error(`Cannot rename rule to [${String(nextId)}] in ${path}: ID already exists`);
        }
        data.rules[mutation.sourceIndex] = { ...mutation.rule };
      } else if (mutation.kind === "delete") {
        data.rules.splice(mutation.sourceIndex, 1);
      } else {
        const target = data.rules[mutation.targetIndex];
        if (!target || typeof target !== "object" || target.id !== mutation.targetId) {
          throw new Error(`Cannot move rule [${mutation.id}] in ${path}: target position changed`);
        }
        const [moved] = data.rules.splice(mutation.sourceIndex, 1);
        if (!moved) throw new Error(`Cannot move rule [${mutation.id}] in ${path}`);
        data.rules.splice(mutation.targetIndex, 0, moved);
      }
    }
    sources.push({ path, data });
  }
  return { warnings, sources };
}

/**
 * Apply structural rule edits against the latest files. Existing entries are
 * verified by array position and ID so stale TUI actions never hit a different
 * rule. Unknown top-level fields and unrelated invalid legacy entries survive.
 */
export async function saveConfigRuleMutations(
  mutations: readonly ConfigRuleMutation[],
  hooks: ConfigCommitHooks = {},
): Promise<{ warnings: string[] }> {
  if (mutations.length === 0) return { warnings: [] };
  const preview = await previewConfigRuleMutations(mutations);
  await publishConfigWrites(preview.sources.map(({ path, data }) => ({
    path,
    content: `${JSON.stringify(data, null, 2)}\n`,
  })), hooks);
  return { warnings: preview.warnings };
}

// ─── File watching (hot reload) ────────────────────────────────────────────

export interface WatchConfigHooks {
  /** Test seam called whenever an FSWatcher is registered. */
  onWatcher?: (watcher: FSWatcher, target: string) => void;
}

/**
 * Watches both global and project-level config files, debounced 300ms
 * before calling onChange. Returns a stop() function to call on
 * session_shutdown.
 */
export function watchConfigs(
  cwd: string,
  onChange: () => void,
  hooks?: WatchConfigHooks,
): () => void {
  return watchConfigPaths(GLOBAL_CONFIG_PATH, getProjectConfigPath(cwd), onChange, hooks);
}
