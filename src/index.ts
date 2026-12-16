/**
 * index.ts
 * Main entry point for the pi-data-masking extension.
 *
 * Core mechanism:
 *  1. context event     — outbound masking: deep-replace every message sent
 *                          to the LLM (the conversation itself is unaffected)
 *  2. message_end event — inbound unmasking: restore real values before the
 *                          AI's response is stored in the conversation
 *  3. tool_call event   — pre-execution unmasking: restore tool arguments in
 *                          place so tools run with real values
 *  4. markdown transformer — display-only unmasking: assistant text and
 *                          thinking render with real values from the first
 *                          streaming delta, so long responses never paint
 *                          placeholders into terminal scrollback (TUI only;
 *                          pi's web client does not use this hook)
 *  5. provider stream wrapper — data-level unmasking: AssistantMessageEvents
 *                          are rewritten before they enter pi's event
 *                          pipeline, so every UI (TUI, pi-web, web UIs built
 *                          on the SDK) streams real values instead of
 *                          placeholders
 *
 * Provenance (first-seen is forever):
 *  - Values first seen in LLM output are never masked for the session
 *    (llmInventedValues): the LLM already knows them, and masking them would
 *    change the representation of its own messages. Only user messages and
 *    tool results register values (protectedValues); assistant history is
 *    re-masked only for already-registered values, so restored echoes never
 *    leak back to the LLM. Provenance is immutable: a later user message or
 *    tool result cannot promote an LLM-invented value to protected.
 *
 * Session key:
 *  - A random sessionKey is generated on session_start
 *  - It stays the same for the whole session (including config hot reloads
 *    and global masking-state changes)
 *  - This guarantees the same real value always maps to the same placeholder
 *    within a session
 *
 * Dynamic placeholder map (regex rules only):
 *  - Real values matched by regex rules aren't known at config-load time, so
 *    masker.ts generates their placeholders at runtime and records them in
 *    dynamicPlaceholderMap.
 *  - dynamicPlaceholderMap shares its lifecycle with sessionKey: created
 *    (cleared) only on session_start; every other path (config hot reload and
 *    global masking-state changes) reuses the same Map reference when
 *    constructing a new Masker, so dynamically generated placeholders stay
 *    stable across rule changes or toggling — only a brand-new session
 *    resets them.
 *
 */

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Model, type Provider } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";
import { Masker } from "./core/masker.ts";
import type { DynamicPlaceholderMap, MaskOptions } from "./core/masker.ts";
import {
  decideMarkedPaths,
  decideToolCallRestore,
  referencedEnvRuleIds,
  ruleIdsInText,
} from "./core/egress-decision.ts";
import {
  createFileMarkerRegistry,
  persistedSecretPathForms,
  propagateCopies,
  referencedMarkedPaths,
  sentMarkedPaths,
  referencesPersistedSecrets,
  structuredTargetPaths,
} from "./core/file-markers.ts";
import { consumerSignatureWord, hasDestinationOverride, hasNetworkSignature } from "./core/network-signature.ts";
import { ghDestinationHost, resolveGitRemote } from "./core/git-remote.ts";
import { resolvedDestinations, shellCommandOf } from "./core/egress-decision.ts";
import { extractDestinationUrls } from "./core/destination-extract.ts";
import {
  AUDIT_ENTRY,
  MARKERS_ENTRY,
  buildMarkerSnapshot,
  loadAuditEvents,
  loadMarkerSnapshot,
  type AuditEvent,
  type AuditEventKind,
} from "./history/audit-log.ts";
import { createMaskingLogViewer } from "./history/log-viewer.ts";
import { readRawConfigFile, saveConfigRuleMutations, SESSIONS_DIR, saveConfigOptionChanges } from "./config/config-loader.ts";
import type { EffectiveScope } from "./core/restore-scope.ts";
import {
  armStreamRestore,
  createStreamRestore,
  registerNativeStreamRestoreProvider,
  registerStreamRestoreProviders,
} from "./stream-restore.ts";
import { openMaskingConfig } from "./ui/config-screen.ts";
import { configuredRuleDisplayName, selectMaskingOption, type ConfigSaveResult, type MaskingUIBridge } from "./ui/masking-common.ts";
import { previewWithRules, toggleGlobalMasking } from "./ui/rule-editor.ts";
import {
  CACHE_IMPACT_HINT,
  DEFAULT_PERSISTED_SECRETS,
  GLOBAL_CONFIG_PATH,
  getProjectConfigPath,
  loadConfig,
  loadConfigFromSnapshot,
  loadPersistentToggle,
  savePersistentToggle,
  watchConfigs,
  migrateProjectOptionsToGlobalFiles,
  repairLegacyCaseSensitiveFile,
} from "./config/config-loader.ts";
import type {
  ConfigSourceSnapshot,
  MaskingConfig,
  RawConfigRule,
} from "./config/config-loader.ts";
import { generateSessionKey } from "./core/placeholder-gen.ts";
import { guidanceNoteForConfig } from "./util/guidance.ts";
import {
  decideGuidanceNotice,
  markGuidanceNoticeShown,
  migrationStatePath,
  readMigrationStateSync,
  writeMigrationState,
} from "./config/migration.ts";
import {
  mergePendingAssistant,
  mergeTranscript,
  transcriptKey,
  type MessageContentHashPair,
  type TranscriptEntry,
} from "./history/history-viewer.ts";
import {
  SESSION_STATE_ENTRY,
  SNAPSHOT_ENTRY,
  buildMessageSnapshot,
  restoreHistory,
  type RestoredHistory,
  type MessageSnapshot,
  type PersistedSessionState,
  type SessionEntryLike,
  type SnapshotBatch,
} from "./history/history-persistence.ts";
import { MaskedCache, hashMessage } from "./core/masked-cache.ts";
import {
  RULE_EPOCH_ENTRY,
  createRuleEpoch,
  restoreRuleEpochs,
  ruleBehaviorFingerprint,
  type RuleEpoch,
  type RuleEpochReason,
} from "./history/rule-epoch.ts";
import {
  EPOCH_TRANSCRIPT_ENTRY,
  appendUnobservedTail,
  createEpochTranscriptState,
  markEpochBatchPersisted,
  mergeEpochFacts,
  mergeEpochPendingAssistant,
  mergeEpochPrefixObservation,
  restoreEpochTranscripts,
  type EpochFactObservation,
  type EpochPrefixObservation,
  type EpochTranscriptBatch,
  type EpochTranscriptState,
  type PrefixComponentFingerprint,
} from "./history/epoch-transcript.ts";

// ─── Types ──────────────────────────────────────────────────────────────────



// Warn once per session when the dynamic placeholder map (regex-discovered
// values) grows past this many entries — it only grows within a session.
const DYNAMIC_MAP_WARN_THRESHOLD = 5000;

// Model guidance appended to the system prompt (options.systemPromptGuidance, default off):
// appended after the masked system prompt to establish the behavioral
// contract for masked values — see guidance.ts and
// docs/model-guidance-design.md. Composed per config so the optional
// placeholder disclosure list reflects the active rule set.

// Upper bound for snapshotContentHashes (last-persisted per-message
// fingerprints). It otherwise mirrors transcript growth, which is unbounded
// by design; overflowing clears it wholesale, costing one re-diff pass.
const SNAPSHOT_CONTENT_HASH_MAX_ENTRIES = 10_000;

// ─── Helpers ──────────────────────────────────────────────────────────────

function statusLabel(
  cfg: MaskingConfig,
  theme: { fg: (color: "dim" | "warning" | "accent", text: string) => string },
): string {
  const configured = cfg.configuredRules.length;
  const active = cfg.rules.length;
  // Dim while masking is on (passive, all-good state); the disabled state
  // uses the warning color so unmasked traffic is hard to miss.
  return cfg.enabled
    ? theme.fg("dim", `pi-data-masking: ${active} active / ${configured} configured`)
    : theme.fg("warning", `pi-data-masking: off · ${active} rule(s) ready`);
}

/**
 * Build latestModelInput for the messages of the most recent provider
 * request. `original` aliases the transcript entry's private clone instead of
 * deep-cloning the whole conversation on every request — every requested
 * message was just merged under the same transcriptKey. The masked
 * fingerprint comes from the boundary observation when available.
 */
function latestInputsFromTranscript(
  entries: readonly TranscriptEntry[],
  originals: readonly Record<string, unknown>[],
  maskedHashAt: (index: number) => string,
): Array<{ original: Record<string, unknown>; maskedHash: string }> {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return originals.map((message, index) => ({
    original: byKey.get(transcriptKey(message, index))?.original ?? message,
    maskedHash: maskedHashAt(index),
  }));
}

// ─── Extension entry point ──────────────────────────────────────────────────

// ─── Out-of-scope approval ─────────────────────────────────────────────

/** Outcome of the out-of-scope approval prompt. */
type GrantOutcome = "once" | "session" | "save" | "decline" | "timeout";

/** Entry written to the session while an approval prompt is open and
 *  again once it closes, so supervision can tell "waiting for the user"
 *  from "running" (the 2026-12-10 incident: a tab looked busy for 5h56m
 *  while nobody could answer). */
const APPROVAL_ENTRY = "pi-data-masking.approval.v1";

/** The approval prompt for a refused-but-asked violation. `sessionLabel`
 *  and `saveLabel` are null when the situation cannot be granted (a
 *  detection gap has no known destination or tool to trust). `detail`
 *  says what is going where — `ui.select` has no message line, so it is
 *  shown as a notice right before the dialog; a prompt that only names
 *  the rule cannot be decided. Cancel and any missing UI close as a
 *  decline — fail closed. */
async function askGrant(
  ui: ExtensionContext["ui"],
  title: string,
  sessionLabel: string | null,
  saveLabel: string | null,
  detail: string,
  timeoutSec: number,
): Promise<GrantOutcome> {
  if (!ui) return "decline";
  if (detail) ui.notify(`pi-data-masking approval — ${detail}`, "warning");
  const options: Array<{ label: string; outcome: GrantOutcome }> = [{ label: "Allow once", outcome: "once" }];
  if (sessionLabel) options.push({ label: sessionLabel, outcome: "session" });
  if (saveLabel) options.push({ label: saveLabel, outcome: "save" });
  options.push({ label: "Block", outcome: "decline" });
  // Unattended fail-closed: nobody at the terminal must not mean "hang
  // forever while looking busy". After the timeout the prompt counts as a
  // decline; a late answer is ignored.
  const timed = timeoutSec > 0
    ? `${title} · waits ${formatDuration(timeoutSec)} for an answer, then blocks`
    : title;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    if (timeoutSec <= 0) return;
    timer = setTimeout(() => resolve("timeout"), timeoutSec * 1000);
    timer.unref?.();
  });
  try {
    const choice = await Promise.race([ui.select(timed, options.map((o) => o.label)), timeout]);
    if (choice === "timeout") return "timeout";
    return options.find((o) => o.label === choice)?.outcome ?? "decline";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function formatDuration(seconds: number): string {
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

/** One line, bounded form of a command for prompts and notices. */
function commandSummary(command: string): string {
  const flat = command.replace(/\s+/g, " ").trim();
  if (!flat) return "(not a shell command)";
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/** Built-in persisted-secrets pseudo-rule: guards the pi sessions directory
 *  (transcripts keep restored values verbatim) and the masking config file
 *  (every rule's `real`) as one vault asset with its own scope. */
export const HISTORY_RULE_ID = "session-history";
export const HISTORY_RULE_NAME = "Session history";

export default async function (pi: ExtensionAPI) {
  function emitApproval(event: { state: "pending" | "answered" | "timeout"; ruleId: string; callId: string; ruleName?: string; tool?: string; destinations?: string[] }): void {
    try {
      pi.appendEntry(APPROVAL_ENTRY, { version: 1, at: Date.now(), ...event });
    } catch {
      // The entry is for supervision only; a failed write must not affect the decision.
    }
  }
  // Register stream-restoring provider wrappers eagerly — see stream-restore.ts.
  registerStreamRestoreProviders(pi);

  let config: MaskingConfig = {
    enabled: false,
    rules: [],
    configuredRules: [],
    options: { showStatusBar: true, systemPromptGuidance: false, disclosePlaceholders: false, persistHistory: true, approvalTimeoutSec: 300, allowlist: [], persistedSecrets: { ...DEFAULT_PERSISTED_SECRETS } },
  };
  let masker = new Masker([]);
  let stopWatching: (() => void) | null = null;
  // Path forms watched by the persisted-secrets protection; both targets are
  // fixed installation paths, so the forms never change during a session.
  const persistedSecretForms = persistedSecretPathForms(SESSIONS_DIR, GLOBAL_CONFIG_PATH);
  let configSnapshot: ConfigSourceSnapshot | undefined;
  /** True while the global config file still carries the legacy
   *  options.caseSensitive key; captured at load time because the in-memory
   *  migration deletes the key from the parsed snapshot. */
  let legacyCaseRepairPending = false;

  /** Validation warnings from the last config activation (loader + compile);
   *  surfaced in the /masking UI after save actions, not in the main chat. */

  // Session key: generated on session_start, stays constant for the whole
  // session (including config hot reloads). Pre-initialized to a valid value to
  // avoid a null pointer if another event fires before session_start.
  let sessionKey: Buffer = generateSessionKey();

  // Upgrade notice state: set at startup for existing-config users who have
  // not seen (or enabled) the model guidance; cleared once the marker file is
  // written and after the user enables guidance. See migration.ts.
  let guidanceNoticePending = false;

  // Dynamic placeholder map (regex-discovered values only): created and
  // cleared on session_start, reused everywhere else — see file header.
  let dynamicPlaceholderMap: DynamicPlaceholderMap = new Map();

  // Provenance sets (see file header): values first seen in LLM output are
  // never masked; values first seen outside model output are masked in
  // every message role. Same lifecycle as dynamicPlaceholderMap.
  let llmInventedValues: Set<string> = new Set();
  let protectedValues: Set<string> = new Set();

  // A local-only replay of messages that crossed the model boundary.
  let transcript: TranscriptEntry[] = [];
  let snapshotSignatures = new Map<string, string>();
  /** Last-persisted content fingerprints per messageKey; lets persistSnapshots
   *  skip buildMessageSnapshot for messages whose original AND masked forms
   *  are provably unchanged since the previous request. */
  let snapshotContentHashes = new Map<string, MessageContentHashPair>();
  let requestSequence = 0;
  let sessionStatePersisted = false;

  // Rule configuration is immutable for one complete agent run (from
  // before_agent_start through agent_settled), including every tool-loop LLM
  // call. Changes that arrive during a run are coalesced here and activated
  // atomically before the next run starts.
  let ruleEpochs: RuleEpoch[] = [];
  let epochTranscripts = new Map<number, EpochTranscriptState>();
  let activeRuleEpoch: RuleEpoch | undefined;
  let activeEpochConfig: MaskingConfig | undefined;
  let persistedEpochIds = new Set<number>();
  let pendingSystemSourceHash: string | undefined;
  let pendingSystemSourceText: string | undefined;
  /** Most recent factual model input, retained only in memory for an immediate
   *  dry-run when masking behavior changes. `original` aliases the
   *  transcript's private clone (maskers never mutate their input — they
   *  build new containers), so no per-request re-clone is needed. */
  let latestModelInput: Array<{ original: Record<string, unknown>; maskedHash: string }> = [];
  let latestSystemPrefix: { source: string; emitted: string } | undefined;
  let agentRunActive = false;
  let pendingConfigActivation: { config: MaskingConfig; reason: RuleEpochReason } | null = null;

  // Masked-output caches (see masked-cache.ts): history messages are
  // immutable between turns and masking is deterministic, so unchanged
  // messages reuse their stored masked form instead of re-running every
  // rule regex. Cleared by invalidateMaskedCaches() on any masker-input
  // change (rebuild, toggle, session_start).
  const maskedCache = new MaskedCache();
  let systemPromptMemo: { input: string; text: string; count: number } | null = null;

  // One-time-per-session warning flags (reset on session_start)
  let fallbackNotifiedThisTurn = false;
  let systemPromptWarned = false;
  let dynamicMapWarned = false;
  let persistenceWarned = false;

  /** True once the session's model-bound transcript actually contains masked
   *  content (original ≠ masked fingerprints seen in resolveMaskedMessage,
   *  including restored history priming). Disabling masking then changes what
   *  the next request sends, invalidating provider prefix cache from the
   *  earliest changed component. When nothing was masked yet, disabling has
   *  no prefix-cache impact and needs no second confirmation. */
  let sessionMaskedOutbound = false;

  // ── Internal helpers ──────────────────────────────────────────────────────

  /** Build a Masker from one immutable config and the session-wide mapping state. */
  function buildMasker(cfg: MaskingConfig): Masker {
    return new Masker(
      cfg.enabled ? cfg.rules : [],
      sessionKey,
      dynamicPlaceholderMap,
      llmInventedValues,
      protectedValues,
      cfg.options.allowlist ?? []
    );
  }

  /** Per-role masking options: assistant history is only re-masked for values
   *  that are already protected (restored echoes); every non-assistant source
   *  may register only values whose first-seen provenance is still unknown. */
  function maskOptionsForRole(role: string | undefined): MaskOptions {
    if (role === "assistant") return { discover: false };
    return { discover: true };
  }

  /** Cache contents depend on rules, case sensitivity, sessionKey-derived
   *  placeholders, and provenance behavior; every path that swaps the Masker
   *  or starts a new session must clear them. Clearing is always safe —
   *  misses merely refill. */
  function invalidateMaskedCaches(): void {
    maskedCache.invalidate();
    systemPromptMemo = null;
  }

  interface ResolvedMaskedMessage {
    masked: unknown;
    pair: MessageContentHashPair;
    /** True when served from cache (fill side effects happened earlier). */
    fromCache: boolean;
    /** masker-reported replacement count; 0 for cache hits. */
    count: number;
  }

  function resolveMaskedMessage(message: unknown, index: number): ResolvedMaskedMessage {
    const key = message !== null && typeof message === "object"
      ? transcriptKey(message as Record<string, unknown>, index)
      : `raw:index:${index}`;
    const hash = hashMessage(message);
    const cached = maskedCache.lookup(key, hash);
    if (cached) {
      // Serve the entry's canonical pair: a hit may have matched via the
      // stored masked-output hash (provider boundary re-checks the context
      // hook's output), and pair.original must stay the un-masked
      // fingerprint either way.
      if (cached.hash !== cached.maskedHash) sessionMaskedOutbound = true;
      return {
        masked: cached.masked,
        pair: { original: cached.hash, masked: cached.maskedHash },
        fromCache: true,
        count: 0,
      };
    }
    const role = (message as { role?: string } | null | undefined)?.role;
    const r = masker.maskValue(message, maskOptionsForRole(role));
    const maskedHash = hashMessage(r.value);
    maskedCache.record(key, hash, maskedHash, r.value);
    if (hash !== maskedHash) sessionMaskedOutbound = true;
    return {
      masked: r.value,
      pair: { original: hash, masked: maskedHash },
      fromCache: false,
      count: r.count,
    };
  }

  /**
   * Mask the system prompt through a one-entry memo. The prompt is static
   * for a session, yet before_agent_start and before_provider_request each
   * mask it; the memo stores the pre-guidance text and callers append
   * options-dependent guidance themselves. Fill runs the full discover:true
   * mask so provenance registration happens exactly once.
   */
  function maskSystemPromptCached(input: string): { text: string; count: number } {
    if (systemPromptMemo !== null && systemPromptMemo.input === input) {
      return systemPromptMemo;
    }
    const r = masker.mask(input, { discover: true });
    systemPromptMemo = { input, text: r.text, count: r.count };
    return systemPromptMemo;
  }

  function persistRuleEpoch(ctx: ExtensionContext, epoch: RuleEpoch): void {
    if (!config.options.persistHistory || persistedEpochIds.has(epoch.epochId)) return;
    // Persist a contiguous chain. This matters when persistHistory was off for
    // an earlier in-memory epoch and is enabled later in the same session.
    for (const candidate of ruleEpochs) {
      if (candidate.epochId > epoch.epochId) break;
      if (persistedEpochIds.has(candidate.epochId)) continue;
      if (candidate.parentEpochId !== undefined && !persistedEpochIds.has(candidate.parentEpochId)) return;
      try {
        pi.appendEntry(RULE_EPOCH_ENTRY, candidate);
        persistedEpochIds.add(candidate.epochId);
      } catch (err) {
        if (!persistenceWarned) {
          persistenceWarned = true;
          ctx.ui.notify(`pi-data-masking: failed to persist masking rule history: ${(err as Error).message}`, "warning");
        }
        return;
      }
    }
  }

  function ensureEpochTranscript(epoch: RuleEpoch): EpochTranscriptState {
    let state = epochTranscripts.get(epoch.epochId);
    if (!state) {
      state = createEpochTranscriptState(epoch);
      epochTranscripts.set(epoch.epochId, state);
    }
    return state;
  }

  function persistEpochTranscriptBatch(
    ctx: ExtensionContext,
    state: EpochTranscriptState,
    batch: EpochTranscriptBatch | undefined,
  ): void {
    if (!batch || !config.options.persistHistory) return;
    ensureSessionStatePersisted(ctx);
    if (!sessionStatePersisted) return;
    persistRuleEpoch(ctx, state.epoch);
    if (!persistedEpochIds.has(state.epoch.epochId)) return;
    try {
      pi.appendEntry(EPOCH_TRANSCRIPT_ENTRY, batch);
      markEpochBatchPersisted(state, batch);
    } catch (err) {
      if (!persistenceWarned) {
        persistenceWarned = true;
        ctx.ui.notify(`pi-data-masking: failed to persist factual masking history: ${(err as Error).message}`, "warning");
      }
    }
  }

  function observeEpochFacts(
    ctx: ExtensionContext,
    observations: readonly EpochFactObservation[],
    capturedAt = Date.now(),
  ): void {
    if (!activeRuleEpoch || observations.length === 0) return;
    const state = ensureEpochTranscript(activeRuleEpoch);
    const { batch } = mergeEpochFacts(state, observations, capturedAt);
    persistEpochTranscriptBatch(ctx, state, batch);
  }

  function prefixValueFingerprint(value: string): string {
    return createHmac("sha256", sessionKey).update(value).digest("hex");
  }

  function prefixComponentFingerprint(source: string, emitted: string): PrefixComponentFingerprint {
    return { sourceHash: prefixValueFingerprint(source), emittedHash: prefixValueFingerprint(emitted) };
  }

  function observeEpochProviderPrefix(ctx: ExtensionContext, observation: EpochPrefixObservation): void {
    if (!activeRuleEpoch) return;
    const state = ensureEpochTranscript(activeRuleEpoch);
    // Keep factual provider-boundary fingerprints for epoch history, but do not
    // show a post-request cache warning: at this point the user can no longer
    // preserve reuse. Actionable warnings belong to the save/reload preflight.
    const { batch } = mergeEpochPrefixObservation(state, observation);
    persistEpochTranscriptBatch(ctx, state, batch);
  }

  /** Persisted so the provisional response survives a restart; the next
   *  boundary observation replaces it and clears the pending flag. */
  function observeEpochPendingAssistant(
    ctx: ExtensionContext,
    original: Record<string, unknown>,
    masked: Record<string, unknown>,
  ): void {
    if (!activeRuleEpoch) return;
    const state = ensureEpochTranscript(activeRuleEpoch);
    const { batch } = mergeEpochPendingAssistant(state, original, masked);
    persistEpochTranscriptBatch(ctx, state, batch);
  }

  function epochObservations(
    originals: readonly Record<string, unknown>[],
    masked: readonly Record<string, unknown>[],
    hashes: readonly MessageContentHashPair[],
  ): EpochFactObservation[] {
    return originals.map((original, index) => ({
      messageKey: transcriptKey(original, index),
      original,
      masked: masked[index] ?? original,
      hashes: hashes[index]!,
    }));
  }

  /** Activate one behavior version; equal behavior reuses the current epoch. */
  function activateConfig(cfg: MaskingConfig, reason: RuleEpochReason, ctx: ExtensionContext): string[] {
    const fingerprint = ruleBehaviorFingerprint(cfg, sessionKey);
    const behaviorChanged = activeRuleEpoch?.behaviorFingerprint !== fingerprint;
    config = cfg;
    masker = buildMasker(cfg);
    // Rule behavior (including per-rule case flags) changed → cached masked
    // outputs are stale.
    invalidateMaskedCaches();
    if (behaviorChanged) {
      const epoch = createRuleEpoch({
        config: cfg,
        previousConfig: activeEpochConfig,
        previousEpoch: activeRuleEpoch,
        sessionKey,
        reason,
      });
      ruleEpochs.push(epoch);
      activeRuleEpoch = epoch;
    }
    activeEpochConfig = cfg;
    if (activeRuleEpoch) {
      ensureEpochTranscript(activeRuleEpoch);
      persistRuleEpoch(ctx, activeRuleEpoch);
    }
    return masker.warnings;
  }

  interface ConfigImpactPreview {
    systemChanged: boolean;
    changedMessageCount: number;
    firstChangedIndex: number;
  }

  /**
   * Dry-run a candidate behavior against the most recent factual model input.
   * Mutable Masker inputs are cloned, so previewing cannot reserve a
   * placeholder or alter first-seen provenance. Compaction, later extensions,
   * serialization, and provider policy remain outside this local estimate.
   *
   * Both sides of every comparison are fresh re-masks (candidate vs the
   * config that is currently slated to run), never the recorded maskedHash.
   * Re-masking with the current config cancels out recorder drift (stale
   * cache entries, restored sessions, changed toggles), so a rule that has
   * never fired on any message produces no diff and no confirmation prompt.
   */
  function previewConfigImpact(cfg: MaskingConfig): ConfigImpactPreview | undefined {
    if (latestModelInput.length === 0 && !latestSystemPrefix) return undefined;
    const baseCfg = pendingConfigActivation?.config ?? config;
    const previewMaskerFor = (c: MaskingConfig) => new Masker(
      c.enabled ? c.rules : [],
      sessionKey,
      new Map(dynamicPlaceholderMap),
      new Set(llmInventedValues),
      new Set(protectedValues),
      c.options.allowlist ?? [],
    );

    // Guidance/disclosure options only affect the deterministically appended
    // note, so a note diff alone proves the next request's system prefix
    // changes — no factual baseline needed. This also covers restored
    // sessions, where the factual system prefix was never observed in this
    // process and cannot be recovered from the transcript.
    const guidanceNoteFor = (c: MaskingConfig) =>
      c.enabled && c.rules.length > 0 ? guidanceNoteForConfig(c) ?? "" : "";
    let systemChanged = guidanceNoteFor(baseCfg) !== guidanceNoteFor(cfg);
    if (latestSystemPrefix) {
      const emittedWith = (c: MaskingConfig) => {
        let emitted = latestSystemPrefix!.source;
        if (c.enabled && c.rules.length > 0) {
          emitted = previewMaskerFor(c).mask(emitted, { discover: true }).text;
          const guidanceNote = guidanceNoteForConfig(c);
          if (guidanceNote) emitted += "\n\n" + guidanceNote;
        }
        return emitted;
      };
      systemChanged = emittedWith(cfg) !== emittedWith(baseCfg) || systemChanged;
    }

    const baselineMasker = previewMaskerFor(baseCfg);
    const candidateMasker = previewMaskerFor(cfg);
    let changedMessageCount = 0;
    let firstChangedIndex = -1;
    for (let index = 0; index < latestModelInput.length; index++) {
      const entry = latestModelInput[index]!;
      const role = (entry.original as { role?: string }).role;
      const options = maskOptionsForRole(role);
      const remask = (masker: Masker) => masker.maskValue(entry.original, options).value;
      if (hashMessage(remask(candidateMasker)) === hashMessage(remask(baselineMasker))) continue;
      changedMessageCount++;
      if (firstChangedIndex < 0) firstChangedIndex = index;
    }

    if (!systemChanged && changedMessageCount === 0) return undefined;
    return { systemChanged, changedMessageCount, firstChangedIndex };
  }

  function configImpactMessage(prediction: ConfigImpactPreview): string {
    const history = prediction.changedMessageCount > 0
      ? `${prediction.changedMessageCount} existing conversation message${prediction.changedMessageCount === 1 ? "" : "s"} (earliest #${prediction.firstChangedIndex + 1})`
      : "";
    const target = prediction.systemChanged
      ? `the provider system prompt${history ? ` and ${history}` : ""}`
      : history;
    const activation = agentRunActive
      ? "\n\nThe active agent run keeps its current rules; this estimate applies when the pending change activates."
      : "";
    return `Local preflight expects this change to alter ${target}. The altered prefix may cause cache misses from the earliest changed component onward.${activation}`;
  }

  /** Compact variant of configImpactMessage for inline display on the
   *  /masking screen header. */
  function configImpactShortMessage(prediction: ConfigImpactPreview): string {
    const parts: string[] = [];
    if (prediction.systemChanged) parts.push("alters the system prompt");
    if (prediction.changedMessageCount > 0) {
      parts.push(`alters ${prediction.changedMessageCount} message${prediction.changedMessageCount === 1 ? "" : "s"} (earliest #${prediction.firstChangedIndex + 1})`);
    }
    return `${parts.join(" + ")} · ${CACHE_IMPACT_HINT}`;
  }

  async function confirmConfigSave(
    ctx: ExtensionContext,
    cfg: MaskingConfig,
    options: { title?: string; warning?: string; force?: boolean } = {},
    ask?: (title: string, message: string) => Promise<boolean>,
  ): Promise<ConfigSaveResult> {
    const behaviorChanged = activeRuleEpoch?.behaviorFingerprint !== ruleBehaviorFingerprint(cfg, sessionKey);
    const prediction = behaviorChanged ? previewConfigImpact(cfg) : undefined;
    if (options.force) {
      // Safety confirmations (delete/import/batch/disable warnings about
      // exposing values irreversibly) stay blocking.
      const sections = [options.warning, prediction ? configImpactMessage(prediction) : undefined]
        .filter((section): section is string => Boolean(section));
      const title = options.title ?? "Save masking changes?";
      const message = sections.join("\n\n");
      const choice = ask
        ? await ask(title, message) ? "Save anyway" : "Back to editing"
        : await selectMaskingOption(ctx, title, ["Save anyway", "Back to editing"], message);
      return { saved: choice === "Save anyway" };
    }
    // Cache impact alone is a bounded cost, not an irreversible hazard, so a
    // predicted prefix change reminds instead of blocking: the compact
    // estimate returns to the caller for inline display on the /masking
    // screen; epoch records keep it auditable.
    if (prediction) return { saved: true, impact: configImpactShortMessage(prediction) };
    return { saved: true };
  }

  async function candidateConfigFromSources(
    ctx: ExtensionContext,
    sources: Array<{ path: string; data: { rules: RawConfigRule[]; [key: string]: unknown } }>,
  ): Promise<{ config: MaskingConfig; warnings: string[] }> {
    const snapshot: ConfigSourceSnapshot = structuredClone(configSnapshot ?? { global: null, project: null });
    const projectPath = getProjectConfigPath(ctx.cwd);
    for (const source of sources) {
      if (source.path === projectPath) snapshot.project = source.data as unknown as Partial<MaskingConfig>;
      else if (source.path === GLOBAL_CONFIG_PATH) snapshot.global = source.data as unknown as Partial<MaskingConfig>;
    }
    const loaded = loadConfigFromSnapshot(ctx.cwd, sessionKey, snapshot);
    const persisted = await applyPersistentToggle(loaded.config);
    return {
      config: persisted.config,
      warnings: [...loaded.warnings, ...persisted.warnings],
    };
  }

  /** Validate now, preview factual history impact, then activate immediately or coalesce behind the active run. */
  function acceptConfigChange(
    ctx: ExtensionContext,
    cfg: MaskingConfig,
    reason: RuleEpochReason,
  ): "activated" | "queued" {
    if (agentRunActive) {
      pendingConfigActivation = { config: cfg, reason };
      updateStatus(ctx);
      return "queued";
    }
    // A change accepted after the previous run settled supersedes anything
    // that had been queued during that run.
    pendingConfigActivation = null;
    activateConfig(cfg, reason, ctx);
    ensureSessionStatePersisted(ctx);
    updateStatus(ctx);
    return "activated";
  }

  function activatePendingConfig(ctx: ExtensionContext): void {
    if (!pendingConfigActivation) return;
    const pending = pendingConfigActivation;
    pendingConfigActivation = null;
    activateConfig(pending.config, pending.reason, ctx);
    ensureSessionStatePersisted(ctx);
    updateStatus(ctx);
  }

  /** Apply the user-level masking-state override after config-file merging. */
  async function applyPersistentToggle(cfg: MaskingConfig): Promise<{ config: MaskingConfig; warnings: string[] }> {
    const persisted = await loadPersistentToggle();
    if (persisted.enabled === undefined) {
      return { config: cfg, warnings: persisted.warning ? [persisted.warning] : [] };
    }
    return {
      config: { ...cfg, enabled: persisted.enabled },
      warnings: persisted.warning ? [persisted.warning] : [],
    };
  }

  function notifyWarnings(ctx: ExtensionContext, warnings: string[]) {
    for (const w of warnings) ctx.ui.notify(w.startsWith("pi-data-masking:") ? w : `pi-data-masking: ${w}`, "info");
  }

  function updateStatus(ctx: ExtensionContext) {
    if (!config.options.showStatusBar) {
      ctx.ui.setStatus("masking", undefined);
      return;
    }
    // Test harnesses may not provide a theme; fall back to plain text.
    const fg = ctx.ui.theme?.fg.bind(ctx.ui.theme) ?? ((_: "dim" | "warning" | "accent", text: string) => text);
    const pending = pendingConfigActivation ? " " + fg("accent", "· changes pending") : "";
    ctx.ui.setStatus("masking", statusLabel(config, { fg }) + pending);
  }

  async function reloadConfigNow(ctx: ExtensionContext): Promise<void> {
    const loaded = await loadConfig(ctx.cwd, sessionKey, configSnapshot);
    configSnapshot = loaded.snapshot;
    legacyCaseRepairPending = loaded.legacyCasePending;
    const persisted = await applyPersistentToggle(loaded.config);
    // Queued vs activated is surfaced by the status bar ("· changes pending")
    // and the /masking UI, not by chat notifications.
    acceptConfigChange(
      ctx,
      persisted.config,
      "ui_edit",
    );
  }

  /** Persist only new/changed per-message model-input differences.
   *  contentHashes (when provided) skips the full diff/hash walk for
   *  messages whose original AND masked forms are unchanged since the last
   *  persisted request — the common case for history on every turn. */
  function persistSnapshots(
    ctx: ExtensionContext,
    originals: Record<string, unknown>[],
    masked: Record<string, unknown>[],
    contentHashes?: ReadonlyArray<MessageContentHashPair | undefined>,
  ) {
    if (!config.options.persistHistory) return;
    requestSequence++;
    const changed: MessageSnapshot[] = [];
    const changedPairs: Array<{ key: string; pair?: MessageContentHashPair }> = [];
    for (let index = 0; index < originals.length; index++) {
      const original = originals[index]!;
      const maskedMessage = masked[index] ?? original;
      const messageKey = transcriptKey(original, index);
      const pair = contentHashes?.[index];
      if (pair) {
        const prev = snapshotContentHashes.get(messageKey);
        if (
          prev !== undefined &&
          snapshotSignatures.has(messageKey) &&
          prev.original === pair.original &&
          prev.masked === pair.masked
        ) continue;
      }
      const snapshot = buildMessageSnapshot(original, maskedMessage, index);
      if (snapshotSignatures.get(snapshot.messageKey) !== snapshot.signature) {
        changed.push(snapshot);
        changedPairs.push({ key: snapshot.messageKey, pair });
      }
    }
    if (changed.length === 0) return;

    const batch: SnapshotBatch = {
      version: 1,
      requestSequence,
      capturedAt: Date.now(),
      messages: changed,
    };
    try {
      pi.appendEntry(SNAPSHOT_ENTRY, batch);
      if (snapshotContentHashes.size >= SNAPSHOT_CONTENT_HASH_MAX_ENTRIES) snapshotContentHashes.clear();
      for (let i = 0; i < changed.length; i++) {
        snapshotSignatures.set(changed[i]!.messageKey, changed[i]!.signature);
        const recordedPair = changedPairs[i]!.pair;
        if (recordedPair) snapshotContentHashes.set(changedPairs[i]!.key, recordedPair);
      }
    } catch (err) {
      if (!persistenceWarned) {
        persistenceWarned = true;
        ctx.ui.notify(`pi-data-masking: failed to persist masking history: ${(err as Error).message}`, "warning");
      }
    }
  }

  function ensureSessionStatePersisted(ctx: ExtensionContext) {
    if (!config.options.persistHistory || sessionStatePersisted) return;
    const state: PersistedSessionState = { version: 1, sessionKey: sessionKey.toString("base64") };
    try {
      pi.appendEntry(SESSION_STATE_ENTRY, state);
      sessionStatePersisted = true;
    } catch (err) {
      if (!persistenceWarned) {
        persistenceWarned = true;
        ctx.ui.notify(`pi-data-masking: failed to persist masking session state: ${(err as Error).message}`, "warning");
      }
    }
  }

  // ── Display restoration (TUI live view) ─────────────────────────────────

  // Restore real values in rendered assistant text and thinking markdown —
  // including while the response is still streaming. Without this, the TUI
  // displays raw model output (which contains placeholders) until message_end
  // swaps in the restored message; for very long thinking output the masked
  // rendering is committed to terminal scrollback line-by-line and remains
  // visible after completion even though stored history is fully restored.
  //
  // This hook is display-only by contract: it never touches session storage,
  // model-facing context, or tool arguments, and it runs synchronously on
  // every render — hence the single-pass unmaskDisplay() fast path. Only
  // assistant content is transformed: user messages already hold real values
  // locally. Runs for streaming updates, finalized messages, and restored
  // session messages; pi's web client does not use this hook and instead
  // applies the message_end restoration when the message finalizes.
  // Optional chaining keeps the extension loadable on older pi cores (and
  // minimal test harnesses) whose ExtensionAPI predates this hook.
  pi.registerMarkdownTransformer?.((markdown, renderCtx) => {
    if (renderCtx.messageType !== "assistant" && renderCtx.messageType !== "assistant-thinking") {
      return markdown;
    }
    if (!config.enabled || config.rules.length === 0) return markdown;
    return masker.unmaskDisplay(markdown);
  });

  // ── Stream restoration (provider-level, all UIs) ───────────────────────

  // Rewrites provider stream events so placeholders become real values before
  // they reach pi's event pipeline. This is what makes streaming show real
  // values in pi's web client (whose render pipeline ignores the markdown
  // transformer above) and doubles as a data-level guarantee for the TUI.
  // See docs/stream-restore-design.md for the full design.
  const streamRestore = createStreamRestore(() => masker);
  // Pristine provider streams, captured before any registration so the
  // delegation never recurses into our own wrapper (a composed provider's
  // streamWith closure keeps the extension binding from its composition time).
  const pristineProviders = new Map<string, Provider>();
  const pristineProviderStreams = new Map<string, Provider["stream"]>();
  const streamRestoredApis = new Map<string, string>();

  const ensureStreamDisplayRestore = (model: Model<any> | undefined, ctx: ExtensionContext): void => {
    if (!model?.provider || !model.api) return;
    const providerId = model.provider;
    if (streamRestoredApis.get(providerId) === model.api) return;
    let provider = pristineProviders.get(providerId);
    let stream = pristineProviderStreams.get(providerId);
    if (!provider || !stream) {
      try {
        provider = ctx.modelRegistry.getProvider(providerId);
      } catch {
        provider = undefined;
      }
      const fn = provider?.stream;
      if (!provider || typeof fn !== "function") return;
      stream = fn.bind(provider);
      pristineProviders.set(providerId, provider);
      pristineProviderStreams.set(providerId, stream);
    }
    const pristine = stream;
    try {
      // The legacy overload replaces native providers and drops their authentication.
      registerNativeStreamRestoreProvider(pi, provider, pristine, streamRestore);
      streamRestoredApis.set(providerId, model.api);
    } catch {
      // Registration refused — leave streaming untouched.
    }
  };

  pi.on("model_select", (event, ctx) => {
    ensureStreamDisplayRestore(event.model, ctx);
  });

  // Safety net for headless/web sessions where the model may be configured
  // after session_start without a model_select event: before_agent_start
  // fires before every prompt with the model resolved. Idempotent, so the
  // earlier hooks make this a no-op in the common case.
  pi.on("before_agent_start", (_event, ctx) => {
    // Arm the process-wide slot so the factory-time queued provider wrappers
    // (see top of this file) delegate to THIS instance's live masker. arming
    // here — right before the stream starts — also keeps concurrent sessions
    // as fresh as possible.
    armStreamRestore(() => streamRestore);
    ensureStreamDisplayRestore(ctx.model, ctx);
  });

  // ── Session lifecycle ─────────────────────────────────────────────────────

  /**
   * Rebuild branch-derived state (transcript, rule epochs, epoch transcripts)
   * from the session manager's active branch. Runs on session_start and again
   * on session_tree so /tree navigation never leaves the in-memory history
   * (shown by /masking-history) pointing at the previous branch. Returns the
   * restored history so callers can replay messages with the activated config.
   */
  /** Reset every session-scoped mutable field to its fresh-session default.
   *  restoreBranchState() calls this before applying branch-derived state and
   *  session_shutdown() so nothing stale survives the session — the field
   *  list exists exactly once, here, so the two paths cannot drift apart.
   *  Not reset: stopWatching (watcher lifecycle), config/masker/configSnapshot
   *  (config lifecycle), sessionKey (re-derived per branch),
   *  guidanceNoticePending (session_start migration flow). */
  let auditEvents: AuditEvent[] = [];

  function resetSessionState(): void {
    transcript = [];
    snapshotSignatures = new Map();
    snapshotContentHashes = new Map();
    requestSequence = 0;
    sessionStatePersisted = false;
    dynamicPlaceholderMap = new Map();
    llmInventedValues = new Set();
    protectedValues = new Set();
    ruleEpochs = [];
    epochTranscripts = new Map();
    activeRuleEpoch = undefined;
    activeEpochConfig = undefined;
    persistedEpochIds = new Set();
    pendingSystemSourceHash = undefined;
    pendingSystemSourceText = undefined;
    latestModelInput = [];
    latestSystemPrefix = undefined;
    agentRunActive = false;
    pendingConfigActivation = null;
    sessionMaskedOutbound = false;
    invalidateMaskedCaches();
    fallbackNotifiedThisTurn = false;
    systemPromptWarned = false;
    dynamicMapWarned = false;
    auditEvents = [];
    fileMarkers.clear();
    persistenceWarned = false;
  }

  const restoreBranchState = (ctx: ExtensionContext): RestoredHistory => {
    resetSessionState();
    const branchEntries = ctx.sessionManager.getBranch() as unknown as SessionEntryLike[];
    const restored = restoreHistory(branchEntries);
    // Replay the audit trail and file-marker registry from the branch so a
    // resume keeps both the audit view and the custody chain.
    auditEvents = loadAuditEvents(branchEntries);
    const markerSnapshot = loadMarkerSnapshot(branchEntries);
    if (markerSnapshot) fileMarkers.restore(markerSnapshot.markers);
    transcript = restored.transcript;
    snapshotSignatures = restored.signatures;
    requestSequence = restored.requestSequence;
    sessionStatePersisted = sessionStatePersisted || restored.sessionKey !== undefined;

    // A resumed Pi session reuses its persisted key, keeping placeholders
    // stable across process restarts. Sessions predating persistence get a new
    // key and clearly marked missing snapshots for their existing messages.
    sessionKey = restored.sessionKey ?? sessionKey ?? generateSessionKey();
    ruleEpochs = restored.sessionKey ? restoreRuleEpochs(branchEntries) : [];
    epochTranscripts = restoreEpochTranscripts(branchEntries, ruleEpochs, restored.messages);
    // Sessions recorded before pending persistence existed can end before the
    // branch's real last message; fill that gap so /masking-history opens at
    // the live edge even before the next provider request re-observes history.
    appendUnobservedTail(epochTranscripts, restored.messages);
    activeRuleEpoch = ruleEpochs.at(-1);
    activeEpochConfig = undefined;
    persistedEpochIds = new Set(ruleEpochs.map((epoch) => epoch.epochId));
    latestModelInput = transcript.map((entry) => ({
      original: entry.original,
      maskedHash: hashMessage(entry.masked),
    }));
    return restored;
  };

  /** Replay the full active branch locally to rebuild dynamic mappings and
   * first-seen provenance using the restored session key, priming the
   * masked-output cache so the first post-restore request skips re-masking
   * history. Nothing from this pass is counted or sent to the model.
   * Must run with the session's config already activated. */
  const replayBranchMessages = (messages: RestoredHistory["messages"]) => {
    for (let index = 0; index < messages.length; index++) {
      resolveMaskedMessage(messages[index], index);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    ensureStreamDisplayRestore(ctx.model, ctx);
    stopWatching?.();
    const restored = restoreBranchState(ctx);

    configSnapshot = undefined;
    const loaded = await loadConfig(ctx.cwd, sessionKey);
    configSnapshot = loaded.snapshot;
    legacyCaseRepairPending = loaded.legacyCasePending;
    const persisted = await applyPersistentToggle(loaded.config);
    const compileWarnings = activateConfig(persisted.config, "session_start", ctx);

    // Replay the full active branch locally to rebuild dynamic mappings and
    // first-seen provenance using the restored session key, priming the
    // masked-output cache so the first post-restore request skips re-masking
    // history. Nothing from this pass is counted or sent to the model.
    replayBranchMessages(restored.messages);

    ensureSessionStatePersisted(ctx);

    // One-time upgrade notice: only for existing-config users, only until
    // the marker records this notice version. The actual enablement lives
    // in the /masking settings zone; this never blocks or asks inline.
    try {
      const statePath = migrationStatePath(getAgentDir());
      const state = readMigrationStateSync(statePath);
      const configExists = existsSync(GLOBAL_CONFIG_PATH) || existsSync(getProjectConfigPath(ctx.cwd));
      if (decideGuidanceNotice(state, configExists).pending) {
        guidanceNoticePending = true;
        await writeMigrationState(statePath, markGuidanceNoticeShown(state));
        if (!persisted.config.options.systemPromptGuidance) {
          ctx.ui.notify(
            "pi-data-masking: new in this version — model guidance can tell the model how to work with masked values (compare, pass through, transform via tools). Open /masking, Tab to the settings zone to enable it.",
            "info",
          );
        }
      }
    } catch {
      // The notice is best-effort; never block session start over it.
    }

    stopWatching = watchConfigs(ctx.cwd, async () => {
      // Hot reload: reuse the current session's sessionKey and dynamicPlaceholderMap
      const reloaded = await loadConfig(ctx.cwd, sessionKey, configSnapshot);
      configSnapshot = reloaded.snapshot;
      legacyCaseRepairPending = reloaded.legacyCasePending;
      const persistedReload = await applyPersistentToggle(reloaded.config);
      const disposition = acceptConfigChange(
        ctx,
        persistedReload.config,
        "file_reload",
      );
      if (disposition === "activated") ensureSessionStatePersisted(ctx);
      // Queued reloads are surfaced by the status bar and the /masking UI.
    });

    updateStatus(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    // /tree navigation re-points the active branch without reloading the
    // extension, so branch-derived state must be rebuilt here as well —
    // otherwise /masking-history keeps showing the previous branch.
    const restored = restoreBranchState(ctx);
    replayBranchMessages(restored.messages);
    ensureSessionStatePersisted(ctx);
    updateStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    stopWatching?.();
    stopWatching = null;
    resetSessionState();
  });

  // ── Hook 1: context — outbound masking ────────────────────────────────────

  pi.on("context", async (event, ctx) => {
    const messages = event.messages;
    const originals = messages as unknown as Record<string, unknown>[];
    // Retain the complete local replay even while masking is off. When it is
    // enabled, the same entries are replaced below with the actual masked form
    // sent through this boundary.
    if (!config.enabled || config.rules.length === 0) {
      const capturedAt = Date.now();
      const disabledPairs: MessageContentHashPair[] = [];
      for (let index = 0; index < originals.length; index++) {
        const hash = hashMessage(originals[index]);
        disabledPairs.push({ original: hash, masked: hash });
      }
      transcript = mergeTranscript(transcript, originals, originals, capturedAt, disabledPairs);
      latestModelInput = latestInputsFromTranscript(transcript, originals, (index) => hashMessage(originals[index]));
      observeEpochFacts(ctx, epochObservations(originals, originals, disabledPairs), capturedAt);
      persistSnapshots(ctx, originals, originals, disabledPairs);
      return;
    }

    // Mask everything (including history) before returning to the LLM, so
    // it only ever sees placeholders for protected values. History messages
    // are immutable between turns, so resolveMaskedMessage serves their
    // stored masked form from the cache; the full maskValue cost is paid
    // only for new or changed tail messages.
    const maskedMessages: Record<string, unknown>[] = [];
    const contentHashes: MessageContentHashPair[] = [];
    for (let index = 0; index < originals.length; index++) {
      const resolved = resolveMaskedMessage(originals[index], index);
      maskedMessages.push(resolved.masked as Record<string, unknown>);
      contentHashes.push(resolved.pair);
    }

    if (!dynamicMapWarned && dynamicPlaceholderMap.size >= DYNAMIC_MAP_WARN_THRESHOLD) {
      dynamicMapWarned = true;
      ctx.ui.notify(
        `pi-data-masking: regex rules matched ${dynamicPlaceholderMap.size} values this session — a pattern is likely too broad. Narrow it in /masking.`,
        "warning"
      );
    }

    const capturedAt = Date.now();
    transcript = mergeTranscript(
      transcript,
      originals,
      maskedMessages,
      capturedAt,
      contentHashes,
    );
    latestModelInput = latestInputsFromTranscript(
      transcript,
      originals,
      (index) => contentHashes[index]?.masked ?? hashMessage(maskedMessages[index] ?? originals[index]),
    );
    observeEpochFacts(ctx, epochObservations(originals, maskedMessages, contentHashes), capturedAt);
    persistSnapshots(ctx, originals, maskedMessages, contentHashes);
    return { messages: maskedMessages as unknown as typeof event.messages };
  });

  // ── Hook 2: message_end — inbound unmasking ───────────────────────────────

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;

    if (!config.enabled || config.rules.length === 0) {
      const message = event.message as unknown as Record<string, unknown>;
      transcript = mergePendingAssistant(transcript, message, message);
      observeEpochPendingAssistant(ctx, message, message);
      return;
    }

    // Restore real values before storing, so the user always sees the real data
    const { value: message } = masker.unmaskValue(event.message);
    // The response is not part of the outbound context until the next model
    // request. Keep a provisional snapshot so the viewer includes it now; the
    // next context hook replaces it with the exact provider-boundary version.
    const maskedForTranscript = masker.maskValue(message, maskOptionsForRole("assistant")).value;
    transcript = mergePendingAssistant(
      transcript,
      message as unknown as Record<string, unknown>,
      maskedForTranscript as Record<string, unknown>,
    );
    observeEpochPendingAssistant(
      ctx,
      message as unknown as Record<string, unknown>,
      maskedForTranscript as Record<string, unknown>,
    );

    return { message: message as typeof event.message };
  });

  // ── Hook 3: tool_call — pre-execution unmasking with scoped restoration ──

  // Per-turn dedup for scope hold/warn notifications; reset in turn_start.
  let scopeNotifiedThisTurn = new Set<string>();

  // Session-lifetime dedup for consumer warnings (once per rule+path/inline):
  // the warning states a structural fact (the marker chain stops being
  // observable here), which does not change between turns.
  const consumerNotified = new Set<string>();

  /** Offending destinations for notices: show at most two, fold the rest. */
  const capDestinationList = (ds: readonly string[]): string =>
    ds.length <= 2 ? ds.join(", ") : `${ds[0]}, ${ds[1]} (+${ds.length - 2} more)`;

  // Session-scoped file markers: paths that received restored values, plus
  // cp/mv/rsync propagations. Advisory state; persisted to the session so a
  // resume keeps its custody chain.
  const fileMarkers = createFileMarkerRegistry();

  // Session grants: confirmed violations the user approved beyond one call
  // ("Allow … for this session", or added to the rule and saved). Keys are
  // `${ruleId}:${host}` or `${ruleId}:tool:${name}`. Not persisted — dying
  // with the session is the point of "this session"; the saved variant
  // lives on in the rule's config instead.
  const sessionGrants = new Set<string>();
  const sessionGrant = (ruleId: string, key: string): boolean => sessionGrants.has(`${ruleId}:${key}`);

  /** Persist a grant into the rule's config: add hosts to
   *  `restoreScope.destinations` (or a tool name to `tools`) and save the
   *  file the rule lives in. "Always allow" is a config edit, not a
   *  parallel trust store — the file stays the single source of truth. */
  const saveGrantToConfig = async (
    ruleId: string,
    additions: { destinations?: string[]; tool?: string },
  ): Promise<boolean> => {
    // The built-in persisted-secrets pseudo-rule lives under options, not
    // in rules[]: a saved destination goes into its explicit allowlist.
    if (ruleId === HISTORY_RULE_ID) {
      if (!additions.destinations?.length) return false;
      try {
        const raw = await readRawConfigFile(GLOBAL_CONFIG_PATH);
        const current = (raw.options as Record<string, unknown> | undefined)?.persistedSecrets as Record<string, unknown> | undefined;
        const existing = Array.isArray(current?.destinations) ? current!.destinations as string[] : [];
        const next = {
          ...(current ?? {}),
          destinations: [...new Set([...existing, ...additions.destinations])],
        };
        await saveConfigOptionChanges(GLOBAL_CONFIG_PATH, { persistedSecrets: next as never });
        return true;
      } catch {
        return false;
      }
    }
    const configured = config.configuredRules.find((c) => c.rule.id === ruleId);
    if (!configured) return false;
    try {
      const raw = await readRawConfigFile(configured.path);
      const sourceIndex = raw.rules.findIndex((r) => (r as { id?: unknown }).id === ruleId);
      if (sourceIndex < 0) return false;
      const rule = structuredClone(raw.rules[sourceIndex]!) as Record<string, unknown>;
      const scope = { ...((rule.restoreScope as Record<string, unknown> | undefined) ?? {}) };
      if (additions.tool) {
        scope.tools = [...new Set([...((scope.tools as string[] | undefined) ?? []), additions.tool])];
      }
      if (additions.destinations?.length) {
        scope.destinations = [...new Set([...((scope.destinations as string[] | undefined) ?? []), ...additions.destinations])];
      }
      rule.restoreScope = scope;
      await saveConfigRuleMutations([{ kind: "replace", path: configured.path, sourceIndex, id: ruleId, rule: rule as never }]);
      return true;
    } catch {
      return false;
    }
  };

  const recordAudit = (event: AuditEvent): void => {
    auditEvents.push(event);
    try {
      pi.appendEntry(AUDIT_ENTRY, event);
    } catch {
      // Audit is best-effort; never fail a decision over persistence.
    }
  };

  const persistMarkers = (): void => {
    const snapshot: Record<string, string[]> = {};
    for (const path of fileMarkers.markedPaths()) {
      snapshot[path] = [...fileMarkers.ruleIdsFor(path, process.cwd())];
    }
    try {
      pi.appendEntry(MARKERS_ENTRY, buildMarkerSnapshot(new Map(Object.entries(snapshot).map(([p, ids]) => [p, new Set(ids)]))));
    } catch {
      // Same best-effort contract.
    }
  };

  pi.on("tool_call", async (event, ctx) => {
    if (!config.enabled) return;
    // Zero rules disables everything EXCEPT the persisted-secrets vault:
    // transcripts and the config file hold secrets even when no rule is
    // scoped, and the vault's whole point is to guard them regardless.
    if (config.rules.length === 0 && !config.options.persistedSecrets.enabled) return;
    const cwd = process.cwd();
    const command = shellCommandOf(event.toolName, event.input);

    // Destinations the free-form scan cannot see (plan §B1/§B2): a git
    // remote name resolved through .git/config, and the gh API host.
    // A path/file:// git remote is local — the git signature is cleared.
    // resolveGitRemote touches the filesystem only when the command
    // actually runs `git push|fetch|pull|clone|ls-remote`.
    const gitResolution = command !== "" ? resolveGitRemote(command, cwd) : { kind: "unknown" as const };
    const extraDestinations: string[] = [];
    if (gitResolution.kind === "host") extraDestinations.push(gitResolution.host);
    const ghHost = command !== "" ? ghDestinationHost(command) : undefined;
    if (ghHost && !extraDestinations.includes(ghHost)) extraDestinations.push(ghHost);
    const gitRemoteLocal = gitResolution.kind === "local";

    // Effective scopes of the active rules; rules without one restore
    // unconditionally. Recomputed per call — cheap, and always in sync
    // with hot-reloaded configs.
    const scopes = new Map<string, EffectiveScope>();
    for (const configured of config.configuredRules) {
      if (configured.enabled && configured.available && configured.effectiveScope) {
        scopes.set(configured.rule.id, configured.effectiveScope);
      }
    }

    // ── Marker dimension: paths that hold our restored values ──────────
    // The real value is on disk; if the call runs, the leak is already
    // complete — confirmed violations block under strict/semi-strict and
    // ask the user under permissive; the detection-gap form (signature, no
    // verifiable destination) blocks under strict and warns under
    // semi-strict/permissive.
    const markedRefsAll = referencedMarkedPaths(fileMarkers, event.input, cwd);
    // Shell calls narrow to what the command is actually *sending*: the
    // statement that names a marked file must itself carry the outbound
    // action (`git add f && git push`, `cat f | curl …`). A read in an
    // independent statement (`git push … ; wc -l f`) is not a send.
    const markedRefs = command === "" ? markedRefsAll : sentMarkedPaths(command, markedRefsAll);
    const referencedRuleIds = new Set(markedRefs.flatMap((ref) => ref.ruleIds));
    // Persisted secret stores (sessions transcripts, the config file) hold
    // every protected value in plaintext no matter how rules are scoped; a
    // referencing command is governed by the built-in vault pseudo-rule.
    // Shell calls narrow to egress-bearing references: the segment that
    // names a vault path must itself run an outbound action — a local
    // `ls/wc` over session files in one segment of a composite command no
    // longer drags the whole call into the vault gate (see
    // referencesPersistedSecrets for the unit split).
    const persistedSecretsRef = config.enabled && config.options.persistedSecrets.enabled
      && referencesPersistedSecrets(event.input, persistedSecretForms, command);
    if (persistedSecretsRef) referencedRuleIds.add(HISTORY_RULE_ID);
    // $NAME references govern like marked paths: the real value lives in
    // the environment, so a referencing command with egress intent gets
    // the same block/confirm treatment.
    if (command !== "") {
      for (const ruleId of referencedEnvRuleIds(command, scopes)) {
        referencedRuleIds.add(ruleId);
      }
    }
    // The consumer signal watches every marked path the command hands to
    // an opaque process — sent or not — so its scopes come from the
    // un-narrowed references; the egress decision below uses the narrowed set.
    const anyMarkedRuleIds = new Set(referencedRuleIds);
    for (const ref of markedRefsAll) for (const ruleId of ref.ruleIds) anyMarkedRuleIds.add(ruleId);
    if (anyMarkedRuleIds.size > 0 || persistedSecretsRef) {
      const markedScopes = new Map<string, EffectiveScope>();
      for (const ruleId of anyMarkedRuleIds) {
        const scope = scopes.get(ruleId);
        if (scope) {
          // Every scoped rule is governed (mode applies unconditionally);
          // an explicit empty allowlist ([] = never outbound) and a
          // missing key (Anywhere) alike — the two-step path (write file,
          // then blind send) must stay checked either way.
          markedScopes.set(ruleId, scope);
        }
      }
      // Built-in persisted-secrets pseudo-rule: the sessions directory and
      // the masking config hold every secret in plaintext regardless of how
      // rules are scoped, so a referencing command is governed by the
      // "Session history" scope (default strict + [] = any outbound send is
      // a confirmed violation; trustedDestinations does not widen it).
      if (persistedSecretsRef) {
        const vault = config.options.persistedSecrets;
        markedScopes.set(HISTORY_RULE_ID, {
          destinations: vault.destinations,
          tools: undefined,
          envNames: undefined,
          mode: vault.mode,
          onRefuse: vault.onRefuse,
        });
      }
      // Payload≠intent: non-shell tools get structured-fields-only
      // extraction, same discipline as decideToolCallRestore — a write whose
      // content names hosts or session paths is not an outbound call.
      const scanDestinations = resolvedDestinations(masker, event.input, command !== "");
      const destinations =
        command !== "" && hasDestinationOverride(command)
          ? []
          : [...scanDestinations, ...extraDestinations.filter((h) => !scanDestinations.includes(h))];
      const signature = command !== "" && hasNetworkSignature(command, gitRemoteLocal);
      const consumerWord = command !== "" ? consumerSignatureWord(command) : undefined;
      if (markedScopes.size > 0 && destinations.length === 0 && !signature && consumerWord) {
        // Consumer signal: a marked path (or env reference) is handed to a
        // process whose network behavior is not observable (python x.py,
        // source .env). Never blocks — one warning per rule+target per
        // session marks the point where the marker chain stops seeing.
        for (const ruleId of markedScopes.keys()) {
          if (ruleId === HISTORY_RULE_ID) continue; // no marker-chain consumer signal for the vault
          const ruleName =
            config.configuredRules.find((c) => c.rule.id === ruleId)?.rule.name?.trim() || ruleId;
          const paths = markedRefsAll.map((r) => r.path).join(", ");
          recordAudit({
            at: Date.now(),
            kind: "warning",
            basis: "consumer",
            ruleId,
            ruleName,
            tool: event.toolName,
            callId: event.toolCallId,
            detail: `passed to "${consumerWord}"`,
          });
          const key = `consumer:${ruleId}:${paths}`;
          if (!consumerNotified.has(key)) {
            consumerNotified.add(key);
            ctx.ui?.notify(
              `pi-data-masking: "${ruleName}" values in ${paths} are consumed by "${consumerWord}" — ` +
                `that process's network behavior is not observable, so the marker chain stops here. ` +
                `Outbound commands that name these paths are still checked.`,
              "warning",
            );
          }
        }
      }
      if (markedScopes.size > 0 && (destinations.length > 0 || signature)) {
        const markerDecision = decideMarkedPaths(referencedRuleIds, {
          scopes: markedScopes,
          ruleName: (ruleId) =>
            ruleId === HISTORY_RULE_ID
              ? HISTORY_RULE_NAME
              : config.configuredRules.find((c) => c.rule.id === ruleId)?.rule.name?.trim() || ruleId,
          destinations,
          signatureOnly: signature && destinations.length === 0,
          granted: (ruleId, key) => sessionGrant(ruleId, key),
        });
        for (const v of markerDecision.blocked) {
          const key = `marker:${v.ruleId}`;
          recordAudit({
            at: Date.now(),
            kind: "blocked",
            basis: v.offending.length > 0 ? "violation" : "unverifiable",
            ruleId: v.ruleId,
            ruleName: v.ruleName,
            tool: event.toolName,
            callId: event.toolCallId,
            destinations: v.offending.length > 0 ? v.offending : undefined,
            urls: extractDestinationUrls(event.input),
            detail: `paths: ${markedRefs.map((r) => r.path).join(", ")}`,
          });
          if (!scopeNotifiedThisTurn.has(key)) {
            scopeNotifiedThisTurn.add(key);
            ctx.ui?.notify(
              `pi-data-masking: blocked — "${v.ruleName}" values were written to ${markedRefs.map((r) => r.path).join(", ")}` +
                (v.offending.length > 0
                  ? `; destination ${v.offending.join(", ")} is outside the rule's allowed destinations`
                  : "; an outbound command with no verifiable destination was detected"),
              "warning",
            );
          }
        }
        if (markerDecision.blocked.length > 0) {
          const offenders = [...new Set(markerDecision.blocked.flatMap((v) => v.offending))];
          return {
            block: true,
            reason:
              "Blocked by pi-data-masking: this command sends a file that contains restored secret values " +
              `(${markerDecision.blocked.map((v) => `"${v.ruleName}"`).join(", ")}) to a destination outside those rules' scope` +
              (offenders.length > 0 ? ` (${offenders.join(", ")})` : "") +
              ". The real values did not leave this machine. This command will be refused again in the same form; do not retry it unchanged or try to route the file out by other means - adjust the task or ask the user.",
          };
        }
        for (const v of markerDecision.confirm) {
          const paths = markedRefs.map((r) => r.path).join(", ");
          const hostList = v.offending.join(", ");
          // ruleName goes into the dialog title — ui.select has no separate
          // message line, so the title is the only place the user can see
          // which rule is asking.
          const source = v.ruleId === HISTORY_RULE_ID
            ? `the Session history store (${persistedSecretForms.filter((form) => command.includes(form) || markedRefs.some((r) => form.includes(r.path))).slice(0, 2).join(", ") || "session transcripts / masking config"})`
            : `${paths} (holds a value of "${v.ruleName}")`;
          emitApproval({ state: "pending", ruleId: v.ruleId, ruleName: v.ruleName, tool: event.toolName, callId: event.toolCallId, destinations: v.offending });
  let outcome = await askGrant(
            ctx.ui,
            `pi-data-masking: "${v.ruleName}" out-of-scope egress (approval requested)`,
            v.offending.length > 0 ? `Allow ${hostList} for this session` : null,
            v.offending.length > 0 ? `Add ${hostList} to the rule and save` : null,
            `sending ${source}\n  → ${v.offending.length > 0 ? `${hostList} (not in the allowed destinations)` : "a destination that cannot be verified"}\n  command: ${commandSummary(command)}`,
            config.options.approvalTimeoutSec,
          );
          emitApproval({ state: outcome === "timeout" ? "timeout" : "answered", ruleId: v.ruleId, callId: event.toolCallId });
          if (outcome === "timeout") ctx.ui?.notify(`pi-data-masking: approval for "${v.ruleName}" timed out — the call was blocked`, "warning");
          if (outcome === "session" || outcome === "save") {
            for (const host of v.offending) sessionGrants.add(`${v.ruleId}:${host}`);
          }
          if (outcome === "save") {
            const saved = await saveGrantToConfig(v.ruleId, { destinations: v.offending });
            if (!saved) {
              ctx.ui?.notify(`pi-data-masking: failed to add ${hostList} to "${v.ruleName}" — blocking the call`, "warning");
              outcome = "decline"; // fail closed: the rule was not updated
            }
          }
          const allowed = outcome !== "decline" && outcome !== "timeout";
          recordAudit({
            at: Date.now(),
            kind: allowed ? "restored" : "blocked",
            basis: allowed
              ? (outcome === "once" ? "user-approved" : "session-granted")
              : outcome === "timeout" ? "approval-timeout" : "user-declined",
            ruleId: v.ruleId,
            ruleName: v.ruleName,
            tool: event.toolName,
            callId: event.toolCallId,
            destinations: v.offending,
            detail: `paths: ${v.ruleId === HISTORY_RULE_ID ? (persistedSecretForms.filter((form) => command.includes(form) || markedRefs.some((r) => form.includes(r.path))).slice(0, 2).join(", ") || "session transcripts / masking config") : paths}` + (outcome === "save" ? "; added to the rule" : ""),
          });
          if (!allowed) {
            const verdict = outcome === "timeout"
              ? `the approval prompt got no answer within ${formatDuration(config.options.approvalTimeoutSec)} and was declined`
              : "the user declined to send them";
            return {
              block: true,
              reason:
                `Blocked by pi-data-masking: sending ${paths} (contain values of "${v.ruleName}") ` +
                (v.offending.length > 0
                  ? `to ${v.offending.join(", ")}, outside the rule's allowed destinations, was refused: ${verdict}. `
                  : `to a destination that cannot be verified was refused: ${verdict}. `) +
                `The real values did not leave this machine. This command will be refused again in the same form; do not retry it unchanged or try to route the files out by other means - adjust the task or ask the user.`,
            };
          }
        }
        for (const g of markerDecision.granted) {
          recordAudit({
            at: Date.now(),
            kind: "restored",
            basis: "session-granted",
            ruleId: g.ruleId,
            ruleName: g.ruleName,
            tool: event.toolName,
            callId: event.toolCallId,
            destinations: g.offending,
            detail: `paths: ${markedRefs.map((r) => r.path).join(", ")}; session grant: ${g.offending.join(", ")}`,
          });
        }
        for (const v of markerDecision.unverified) {
          const key = `markerwarn:${v.ruleId}`;
          recordAudit({
            at: Date.now(),
            kind: "restored",
            basis: "unverifiable",
            ruleId: v.ruleId,
            ruleName: v.ruleName,
            tool: event.toolName,
            callId: event.toolCallId,
            detail: `(mode: ${scopes.get(v.ruleId)?.mode ?? "permissive"})`,
          });
          if (!scopeNotifiedThisTurn.has(key)) {
            scopeNotifiedThisTurn.add(key);
            ctx.ui?.notify(
              `pi-data-masking: allowed an outbound command on ${markedRefs.map((r) => r.path).join(", ")}` +
                ` — it holds "${v.ruleName}" values and no destination could be verified. Tighten the rule in /masking if unintended.`,
              "warning",
            );
          }
        }
      }
    }

    // cp/mv/rsync propagation runs even for placeholder-free commands
    // (the copied file carries values the arguments never mention).
    if (command !== "") {
      const before = fileMarkers.markedPaths().length;
      propagateCopies(command, fileMarkers, cwd);
      if (fileMarkers.markedPaths().length !== before) persistMarkers();
    }

    // Scope decisions must see placeholders no matter who restored the
    // arguments first. Stream restore deep-unmasks toolCall arguments at
    // `toolcall_end` (for display), so by the time this hook runs the input
    // often holds real values and an unmask-probe finds nothing — the e2e
    // matrix showed every hold/block silently bypassed that way. Re-mask any
    // protected real values first; the scoped decision below then restores
    // what the rule's scope allows and keeps placeholders for what does not.
    let decisionInput: unknown = event.input as unknown;
    try {
      const preMasked = masker.maskValue(structuredClone(event.input));
      if (preMasked.count > 0) decisionInput = preMasked.value;
    } catch {
      // Re-masking is best-effort; the placeholder-form path below still runs.
    }
    const decision = decideToolCallRestore(masker, decisionInput, {
      toolName: event.toolName,
      scopes,
      ruleName: (ruleId) =>
        config.configuredRules.find((c) => c.rule.id === ruleId)?.rule.name?.trim() || ruleId,
      commandSignature: command !== "" && hasNetworkSignature(command, gitRemoteLocal),
      destinationOverride: command !== "" && hasDestinationOverride(command),
      extraDestinations,
      consumerSignature: consumerSignatureWord(command) !== undefined,
      granted: (ruleId, key) => sessionGrant(ruleId, key),
    });
    if (
      decision.count === 0 &&
      decision.violations.length === 0 &&
      decision.confirm.length === 0 &&
      decision.granted.length === 0 &&
      decision.unverified.length === 0
    )
      return;

    // Scope violations block the call outright: a confirmed destination/tool
    // violation under strict/semi-strict, an outbound call with unverifiable
    // destination under strict/semi-strict, or local use of a strict value
    // (use-not-copy) — the command must not run. Permissive confirmed
    // violations are not here: they ask the user below.
    if (decision.violations.length > 0) {
      for (const v of decision.violations) {
        recordAudit({
          at: Date.now(),
          kind: "blocked",
          basis:
            v.reason === "destination" || v.reason === "tool"
              ? "violation"
              : hasNetworkSignature(command, gitRemoteLocal)
                ? "unverifiable"
                : "local",
          ruleId: v.ruleId,
          ruleName: v.ruleName,
          tool: event.toolName,
          callId: event.toolCallId,
          destinations: v.offending.length > 0 ? v.offending : undefined,
          urls: extractDestinationUrls(event.input),
          detail:
            v.reason === "tool"
              ? `tool not in allowlist: ${v.offending.join(", ")}`
              : undefined,
        });
      }
      const sentences = decision.violations.map((v) => {
        const mode = scopes.get(v.ruleId)?.mode ?? "strict";
        if (v.reason === "destination") {
          return `"${v.ruleName}" may not go to ${capDestinationList(v.offending)}. The real value did not leave. This command will be refused again in the same form; adjust the task or ask the user.`;
        }
        if (v.reason === "tool") {
          return `"${v.ruleName}" restores only for its allowed tools; this call used "${v.offending.join(", ")}".`;
        }
        return hasNetworkSignature(command, gitRemoteLocal)
          ? `"${v.ruleName}" (${mode}) blocks outbound calls with no verifiable destination. The real value did not leave. This command will be refused again in the same form; adjust the task or ask the user.`
          : `"${v.ruleName}" (${mode}) may not be written to local files or used by local processes — its value only flows to its allowed destinations. The real value did not leave. This command will be refused again in the same form; adjust the task or ask the user.`
      });
      return { block: true, reason: `Blocked by pi-data-masking: ${sentences.join(" ")}` };
    }

    // Refused-but-asked violations (rule's onRefuse=ask): the value is
    // restored, but the call runs only with the user's approval
    // (no UI → decline, fail closed). Destination and tool violations can
    // be granted beyond one call; a detection gap cannot (there is no
    // known destination or tool to trust).
    const confirmRuleIds = new Set<string>();
    for (const v of decision.confirm) {
      confirmRuleIds.add(v.ruleId);
      const mode = scopes.get(v.ruleId)?.mode ?? "strict";
      const grantable = v.reason !== "no-destination";
      const hostList = capDestinationList(v.offending);
      // ruleName goes into the dialog title — ui.select has no separate
      // message line, so the title is the only place the user can see
      // which rule is asking.
      emitApproval({ state: "pending", ruleId: v.ruleId, ruleName: v.ruleName, tool: event.toolName, callId: event.toolCallId, destinations: v.reason === "tool" ? [] : v.offending });
      let outcome = await askGrant(
        ctx.ui,
        `pi-data-masking: "${v.ruleName}" (${mode}) out-of-scope use (approval requested)`,
        grantable
          ? v.reason === "tool"
            ? `Allow tool "${v.offending.join(", ")}" for this session`
            : `Allow ${hostList} for this session`
          : null,
        grantable
          ? v.reason === "tool"
            ? `Add "${v.offending.join(", ")}" to the rule and save`
            : `Add ${hostList} to the rule and save`
          : null,
        v.reason === "tool"
          ? `tool "${event.toolName}" is not allowed for this value\n  command: ${commandSummary(command)}`
          : `a value of "${v.ruleName}" in this ${event.toolName} call\n  → ${v.offending.length > 0 ? `${hostList} (${v.reason === "destination" ? "not in the allowed destinations" : "cannot be verified"})` : "a destination that cannot be verified"}\n  command: ${commandSummary(command)}`,
        config.options.approvalTimeoutSec,
      );
      emitApproval({ state: outcome === "timeout" ? "timeout" : "answered", ruleId: v.ruleId, callId: event.toolCallId });
      if (outcome === "session" || outcome === "save") {
        if (v.reason === "tool") {
          for (const toolName of v.offending) sessionGrants.add(`${v.ruleId}:tool:${toolName}`);
        } else {
          for (const host of v.offending) sessionGrants.add(`${v.ruleId}:${host}`);
        }
      }
      if (outcome === "save") {
        const saved = await saveGrantToConfig(
          v.ruleId,
          v.reason === "tool" ? { tool: v.offending[0]! } : { destinations: v.offending },
        );
        if (!saved) {
          ctx.ui?.notify(`pi-data-masking: failed to update "${v.ruleName}" — blocking the call`, "warning");
          outcome = "decline"; // fail closed: the rule was not updated
        }
      }
      const allowed = outcome !== "decline" && outcome !== "timeout";
      recordAudit({
        at: Date.now(),
        kind: allowed ? "restored" : "blocked",
        basis: allowed ? (outcome === "once" ? "user-approved" : "session-granted") : outcome === "timeout" ? "approval-timeout" : "user-declined",
        ruleId: v.ruleId,
        ruleName: v.ruleName,
        tool: event.toolName,
        callId: event.toolCallId,
        destinations: v.offending.length > 0 && v.reason !== "tool" ? v.offending : undefined,
        detail:
          (v.reason === "tool"
            ? `tool not in allowlist: ${v.offending.join(", ")}`
            : v.reason === "destination"
              ? "outside allowed destinations"
              : hasNetworkSignature(command, gitRemoteLocal)
                ? "outbound call with no verifiable destination"
                : "local use (use-not-copy)") + (outcome === "save" ? "; added to the rule" : ""),
      });
      if (!allowed) {
        const verdict = outcome === "timeout"
          ? `the approval prompt got no answer within ${formatDuration(config.options.approvalTimeoutSec)} and was declined`
          : "the user declined the call";
        const situation = v.reason === "tool"
          ? `"${v.ruleName}" restores only for its allowed tools, and this call used "${v.offending.join(", ")}"`
          : v.reason === "destination"
            ? `it sends the value to ${capDestinationList(v.offending)}, outside the rule's allowed destinations`
            : hasNetworkSignature(command, gitRemoteLocal)
              ? "it sends the value to a destination that cannot be verified"
              : "it writes the value to a local file or process";
        return {
          block: true,
          reason: `Blocked by pi-data-masking: ${verdict} (${situation}). The real value did not leave this machine. This command will be refused again in the same form; do not retry it unchanged or try to move the value by other means - adjust the task or ask the user.`,
        };
      }
    }

    // Update event.input in place so the tool runs with the (scoped) real
    // arguments.
    if (decision.count > 0) {
      const unmasked = decision.value as Record<string, unknown>;
      for (const key of Object.keys(unmasked)) {
        (event.input as Record<string, unknown>)[key] = unmasked[key];
      }
      // The value now lives on disk at the write targets — extend custody
      // one hop so later outbound references to it stay checked. Every
      // target is marked: `tee f1 f2` materializes the value twice.
      for (const target of structuredTargetPaths(event.toolName, event.input)) {
        fileMarkers.mark(target, cwd, new Set(decision.restoredRuleIds));
      }
      persistMarkers();
    }

    // Audit: one factual entry per rule decision on this call. Confirmed
    // violations already recorded their own entry above.
    const auditDestinations = resolvedDestinations(masker, event.input);
    const grantedRuleIds = new Set(decision.granted.map((g) => g.ruleId));
    for (const g of decision.granted) {
      recordAudit({
        at: Date.now(),
        kind: "restored",
        basis: "session-granted",
        ruleId: g.ruleId,
        ruleName: g.ruleName,
        tool: event.toolName,
        callId: event.toolCallId,
        destinations: g.reason === "tool" ? undefined : g.offending,
        detail: g.reason === "tool"
          ? `session grant: tool ${g.offending.join(", ")}`
          : `session grant: ${g.offending.join(", ")}`,
      });
    }
    for (const ruleId of decision.restoredRuleIds) {
      if (confirmRuleIds.has(ruleId) || grantedRuleIds.has(ruleId)) continue;
      // Basis reflects the rule's own check, not the presence of any URL in
      // the arguments: "verified" only when the rule's destination allowlist
      // actually matched (scoped rules), extraction-based for scopeless rules
      // (no check exists to verify against).
      const scoped = scopes.has(ruleId);
      const basis = scoped
        ? (decision.verifiedRuleIds.includes(ruleId) ? "verified" : "local")
        : (auditDestinations.length > 0 ? "verified" : "local");
      recordAudit({
        at: Date.now(),
        kind: "restored",
        basis,
        ruleId,
        ruleName: config.configuredRules.find((c) => c.rule.id === ruleId)?.rule.name?.trim() || ruleId,
        tool: event.toolName,
        callId: event.toolCallId,
        destinations: auditDestinations.length > 0 ? auditDestinations : undefined,
        urls: basis === "verified" ? extractDestinationUrls(event.input) : undefined,
      });
    }
    for (const unverified of decision.unverified) {
      recordAudit({
        at: Date.now(),
        kind: "restored",
        basis: "unverifiable",
        ruleId: unverified.ruleId,
        ruleName: unverified.ruleName,
        tool: event.toolName,
        callId: event.toolCallId,
        detail: `(mode: ${scopes.get(unverified.ruleId)?.mode ?? "permissive"})`,
      });
    }
    for (const consumed of decision.consumed) {
      recordAudit({
        at: Date.now(),
        kind: "warning",
        basis: "consumer",
        ruleId: consumed.ruleId,
        ruleName: consumed.ruleName,
        tool: event.toolName,
        callId: event.toolCallId,
      });
      const key = `consumer:${consumed.ruleId}:inline`;
      if (!consumerNotified.has(key)) {
        consumerNotified.add(key);
        ctx.ui?.notify(
          `pi-data-masking: "${consumed.ruleName}" is passed to a code-executing command — ` +
            `that process's network behavior is not observable, so scope checks stop here. ` +
            `Use a literal destination or an allowlisted tool if this value must leave.`,
          "warning",
        );
      }
    }

    // Detection-gap notices, once per turn per (rule, kind).
    if (ctx.ui && decision.unverified.length > 0) {
      for (const unverified of decision.unverified) {
        const key = `warn:${unverified.ruleId}:${unverified.kind}`;
        if (scopeNotifiedThisTurn.has(key)) continue;
        scopeNotifiedThisTurn.add(key);
        ctx.ui.notify(
          `pi-data-masking: restored "${unverified.ruleName}" (${scopes.get(unverified.ruleId)?.mode ?? "permissive"}) — no verifiable destination; ` +
            `the real value was passed to the command. Tighten the rule in /masking if unintended.`,
          "warning",
        );
      }
    }
  });

  // ── Hook 3b: tool_result — read-result marking ────────────────────
  // When a read-like call's masked result contains values of rule X and
  // the call referenced path F, mark "F contains values of rule X" — the
  // custody chain then covers values that already lived on disk before
  // the session (the model read the file; a later outbound reference to
  // it gets the marker-dimension check).
  pi.on("tool_result", (event) => {
    if (!config.enabled || config.rules.length === 0) return;
    if (event.toolName !== "read" && event.toolName !== "grep" && event.toolName !== "find") return;
    const path = (event.input as Record<string, unknown>).path;
    if (typeof path !== "string" || !path.trim()) return;
    const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const ruleIds = ruleIdsInText(masker, text);
    if (ruleIds.size === 0) return;
    fileMarkers.mark(path, process.cwd(), ruleIds);
  });

  // ── Hook 4: turn_start — reset the per-turn fallback notification flag ────

  pi.on("turn_start", async () => {
    fallbackNotifiedThisTurn = false;
    scopeNotifiedThisTurn = new Set();
  });

  // before_agent_start normally pins the run before agent_start fires. The
  // latter is a fallback for programmatic continuations that skip prompt
  // assembly. Keep the pin through every tool-loop turn until agent_settled.
  pi.on("agent_start", async (_event, ctx) => {
    if (agentRunActive) return;
    activatePendingConfig(ctx);
    agentRunActive = true;
  });

  pi.on("agent_settled", async () => {
    agentRunActive = false;
    pendingSystemSourceHash = undefined;
    pendingSystemSourceText = undefined;
  });

  // ── Hook 5: before_agent_start — mask the system prompt (default on) ──────

  pi.on("before_agent_start", async (event, ctx) => {
    activatePendingConfig(ctx);
    agentRunActive = true;
    pendingSystemSourceHash = prefixValueFingerprint(event.systemPrompt);
    pendingSystemSourceText = event.systemPrompt;
    // Capture the model-facing system prefix for the save-time preflight.
    // before_provider_request re-observes it (and refines this value) when the
    // provider payload carries a string system field, but OpenAI-style
    // payloads keep the prompt inside messages, so this hook is the only
    // provider-independent capture point. Must mirror the emittedWith logic
    // in previewConfigImpact.
    let emitted = event.systemPrompt;
    if (config.enabled && config.rules.length > 0) {
      emitted = maskSystemPromptCached(event.systemPrompt).text;
      const guidanceNote = guidanceNoteForConfig(config);
      if (guidanceNote) emitted += "\n\n" + guidanceNote;
    }
    latestSystemPrefix = { source: event.systemPrompt, emitted };
    if (!config.enabled || config.rules.length === 0) return;
    // Memoized: the prompt is static per session and is masked again at the
    // provider boundary; fill registers provenance exactly once.
    const r = maskSystemPromptCached(event.systemPrompt);
    let text = r.text;
    const guidanceNote = guidanceNoteForConfig(config);
    if (guidanceNote) {
      text += "\n\n" + guidanceNote;
    }
    if (r.count > 0 && !systemPromptWarned) {
      systemPromptWarned = true;
      ctx.ui.notify(
        `pi-data-masking: system prompt contained ${r.count} sensitive value(s) and was masked before sending; if this is unexpected, review your masking rules`,
        "warning"
      );
    }
    if (r.count === 0 && !config.options.systemPromptGuidance) return;
    return { systemPrompt: text };
  });

  // ── Hook 6: before_provider_request — final outbound safety net ────────────

  pi.on("before_provider_request", async (event, ctx) => {
    const payload = event.payload;
    if (payload === null || typeof payload !== "object") return;

    const record = payload as Record<string, unknown>;
    const maskingActive = config.enabled && config.rules.length > 0;
    let intercepted = 0;

    if (!maskingActive) {
      if (Array.isArray(record.messages)) {
        const observations: EpochFactObservation[] = [];
        for (let index = 0; index < record.messages.length; index++) {
          const message = record.messages[index];
          if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
          const hash = hashMessage(message);
          observations.push({
            messageKey: transcriptKey(message as Record<string, unknown>, index),
            original: message as Record<string, unknown>,
            masked: message as Record<string, unknown>,
            hashes: { original: hash, masked: hash },
          });
        }
        observeEpochFacts(ctx, observations);
      }
    } else if (Array.isArray(record.messages)) {
      let changedCount = 0;
      const source = record.messages as unknown[];
      const maskedMessages: unknown[] = new Array(source.length);
      const boundaryObservations: EpochFactObservation[] = [];
      for (let index = 0; index < source.length; index++) {
        const m = source[index];
        const resolved = resolveMaskedMessage(m, index);
        maskedMessages[index] = resolved.masked;
        // A context-produced masked object hits via pair.masked and has already
        // been recorded. An unmasked source (including injected content or a
        // request that bypassed context) matches pair.original and is a new
        // factual boundary observation. Equal hashes are harmlessly deduped.
        if (
          m !== null && typeof m === "object" && !Array.isArray(m) &&
          resolved.masked !== null && typeof resolved.masked === "object" && !Array.isArray(resolved.masked) &&
          hashMessage(m) === resolved.pair.original
        ) {
          boundaryObservations.push({
            messageKey: transcriptKey(m as Record<string, unknown>, index),
            original: m as Record<string, unknown>,
            masked: resolved.masked as Record<string, unknown>,
            hashes: resolved.pair,
          });
        }
        // Cache hits mean the context hook already sent this exact content
        // through the masker — only fills can be boundary interceptions.
        // Assistant re-masking at this boundary is bookkeeping and never
        // counts toward the fallback notice.
        const role = (m as { role?: string } | null)?.role;
        if (!resolved.fromCache && role !== "assistant") intercepted += resolved.count;
        if (hashMessage(m) !== resolved.pair.masked) changedCount++;
      }
      // Replace the payload only when something actually differs; system and
      // prompt below are still scanned unconditionally either way.
      if (changedCount > 0) record.messages = maskedMessages;
      observeEpochFacts(ctx, boundaryObservations);
    }

    let system: PrefixComponentFingerprint | undefined;
    if (typeof record.system === "string") {
      const source = record.system;
      if (maskingActive) {
        const r = maskSystemPromptCached(source);
        if (r.count > 0) {
          record.system = r.text;
          intercepted += r.count;
        }
      }
      const originalSource = pendingSystemSourceText ?? source;
      latestSystemPrefix = { source: originalSource, emitted: record.system as string };
      system = {
        sourceHash: pendingSystemSourceHash ?? prefixValueFingerprint(source),
        emittedHash: prefixValueFingerprint(record.system as string),
      };
    }

    let prompt: PrefixComponentFingerprint | undefined;
    if (typeof record.prompt === "string") {
      const source = record.prompt;
      if (maskingActive) {
        const r = masker.mask(source, { discover: true });
        if (r.count > 0) {
          record.prompt = r.text;
          intercepted += r.count;
        }
      }
      prompt = prefixComponentFingerprint(source, record.prompt as string);
    }

    observeEpochProviderPrefix(ctx, { observedAt: Date.now(), system, prompt });

    if (maskingActive && intercepted > 0 && !fallbackNotifiedThisTurn) {
      fallbackNotifiedThisTurn = true;
      ctx.ui.notify(
        `pi-data-masking: ${intercepted} sensitive value(s) intercepted at the provider request boundary (bypassed the context hook — check other extensions or injected content)`,
        "warning"
      );
    }

    if (maskingActive) return payload;
  });

  // Bridge between the /masking UI modules and the extension closure.
  const maskingUIBridge: MaskingUIBridge = {
    config: () => config,
    effectiveConfig: () => pendingConfigActivation?.config ?? config,
    activationPending: () => pendingConfigActivation !== null,
    sessionKey: () => sessionKey,
    sessionMaskedOutbound: () => sessionMaskedOutbound,
    guidanceNoticePending: () => guidanceNoticePending,
    clearGuidanceNotice: () => {
      guidanceNoticePending = false;
    },
    candidateConfigFromSources,
    acceptConfigChange,
    confirmConfigSave,
    reloadConfigNow,
    notifyWarnings,
    staleProjectOptions: () => {
      const options = configSnapshot?.project?.options as Record<string, unknown> | undefined;
      if (!options || typeof options !== "object" || Array.isArray(options)) return [];
      return Object.keys(options);
    },
    legacyCasePending: () => legacyCaseRepairPending,
    repairLegacyCase: async (ctx) => {
      try {
        const changes = await repairLegacyCaseSensitiveFile(GLOBAL_CONFIG_PATH);
        legacyCaseRepairPending = false;
        if (changes) await reloadConfigNow(ctx);
        return changes ?? undefined;
      } catch (err) {
        notifyWarnings(ctx, [(err as Error).message]);
        return undefined;
      }
    },
    migrateProjectOptionsToGlobal: async (ctx) => {
      try {
        const fields = await migrateProjectOptionsToGlobalFiles(getProjectConfigPath(ctx.cwd), GLOBAL_CONFIG_PATH);
        if (fields) await reloadConfigNow(ctx);
        return fields;
      } catch (err) {
        notifyWarnings(ctx, [(err as Error).message]);
        return undefined;
      }
    },
  };

  pi.registerCommand("masking", {
    description: "Enable/disable masking and configure rules (real values stay hidden)",
    handler: async (args, ctx) => {
      const [sub, ...rest] = (typeof args === "string" ? args : "").trim().split(/\s+/).filter(Boolean);
      if (!sub) {
        await openMaskingConfig(maskingUIBridge, ctx);
        return;
      }
      if (sub === "test") {
        const input = rest.join(" ");
        if (!input) {
          ctx.ui.notify("Usage: /masking test <text> — runs the effective rules over the text. For repeated testing, the test area inside /masking lets you edit the text in place.", "info");
          return;
        }
        const cfg = maskingUIBridge.effectiveConfig();
        const names = new Map(cfg.configuredRules.map((configured) => [configured.rule.id, configuredRuleDisplayName(configured)]));
        const preview = previewWithRules(maskingUIBridge, input, cfg.rules, names);
        const state = cfg.enabled ? "on" : "OFF (masking is globally disabled; this is a dry run)";
        const lines = [
          `Masking ${state} · ${preview.count} value(s) masked · ${preview.attribution}`,
          ...preview.warnings,
          preview.text,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      if (sub === "on" || sub === "off") {
        const enabled = sub === "on";
        if (maskingUIBridge.effectiveConfig().enabled === enabled) {
          ctx.ui.notify(`Data masking is already ${enabled ? "enabled" : "disabled"}`, "info");
          return;
        }
        await toggleGlobalMasking(maskingUIBridge, ctx);
        return;
      }
      ctx.ui.notify(`Unknown subcommand "${sub}" — supported: test <text>, on, off; plain /masking opens the config UI`, "warning");
    },
  });

  // ── Command: /masking-history ────────────────────────────────────────────

  pi.registerCommand("masking-history", {
    description: "Replay masking results and restoration decisions (Tab switches tabs)",
    handler: async (_args, ctx) => {
      const epochViews = [...epochTranscripts.values()]
        .filter((state) => state.entries.length > 0)
        .sort((left, right) => left.epoch.epochId - right.epoch.epochId)
        .map((state) => ({
          epoch: state.epoch,
          entries: state.entries,
        }));
      if (epochViews.length === 0 && transcript.length === 0 && auditEvents.length === 0) {
        ctx.ui.notify("Nothing has crossed the masking boundary yet — no masked views or restoration events", "info");
        return;
      }
      await ctx.ui.custom<void>((tui, theme, keybindings, done) =>
        createMaskingLogViewer(
          tui,
          theme,
          keybindings,
          {
            epochViews,
            transcript,
            auditEvents,
            defaultTab: epochViews.length > 0 || transcript.length > 0 ? "views" : "audit",
          },
          done,
        ),
      {
        overlay: true,
        overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 },
      });
    },
  });

}
