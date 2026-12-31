// omp extension: lemonade-server provider with capability-aware discovery.
//
// Registers chat providers "lemonade" (local, LEMONADE_BASE_URL, default
// http://localhost:13305) and "lemonade-<name>" (LAN), plus companion judge
// providers "lemonade-judge" and "lemonade-<name>-judge" for each entry of
// LEMONADE_LAN_SERVERS (0 or more, e.g.
// "office=http://192.168.1.37:13305,kitchen=192.168.1.50"). Key-protected
// servers authenticate with `Authorization: Bearer <key>`: lemonade gates its
// regular API endpoints on a server-side LEMONADE_API_KEY. This extension
// reads its credential from LEMONADE_API_KEY (LEMONADE_ADMIN_API_KEY as
// fallback) for the local server and LEMONADE_LAN_<NAME>_API_KEY per LAN
// server. Each provider's fetchDynamicModels maps that server's /v1/models
// `labels` onto omp model
// metadata: the `reasoning` label onto a thinking effort ladder (off =>
// reasoning_effort:"none"), `vision` onto image input, `chat` onto the chat
// roster filter, `classification` + `systemone` onto native `judge` models
// (`nace-systemone` over `/v1/systemone`, with vision from the `vision` label,
// an `mmproj` checkpoint, or the FLM recipe), and the
// reported-or-derived output cap onto maxTokens. Chat and judge providers are
// separate because their endpoint roots differ. Each discovery fetch stays
// inside omp's 15 s dynamic-model timeout and namespaces model IDs
// (`lemonade-office/<id>` and `lemonade-office-judge/<id>`), so two servers
// hosting the same model never collide. Models that reason without the
// `reasoning` label are tracked per server in the gitignored
// extra-reasoning.local.json next to this file; run /lemonade-probe inside omp
// to populate it. Install, configuration, and limitations: see README.md.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// lemonade's default listen port; appended to LAN entries that give only a
// host (or host-less URL) so `office=192.168.1.37` works.
const DEFAULT_LEMONADE_PORT = 13305;

// The local server's fixed key in extra-reasoning.local.json and in
// /lemonade-probe selection. Its provider is the unsuffixed "lemonade".
const LOCAL_SERVER_NAME = "local";

// Read an API key from the environment; unset or blank means keyless.
const readEnvKey = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
};

// Env var holding LAN server `name`'s key: `office` ->
// LEMONADE_LAN_OFFICE_API_KEY. The LEMONADE_LAN_ prefix keeps these names
// out of two collision paths: `admin` would otherwise derive
// LEMONADE_ADMIN_API_KEY, the var the local fallback reads (a LAN `admin`
// entry and the local server silently sharing one key), and lemonade itself
// owns LEMONADE_<PROVIDER>_API_KEY for cloud providers (e.g. an `office`
// cloud recipe on a lemond sharing this environment). `-` maps to `_` so the
// name stays a POSIX-shell identifier; `a-b` and `a_b` collapse onto the same
// variable.
const lanKeyEnvName = (name: string): string =>
  `LEMONADE_LAN_${name.toUpperCase().replace(/-/g, "_")}_API_KEY`;

interface LemonadeServer {
  /** Key in extra-reasoning.local.json and /lemonade-probe argument. */
  name: string;
  /** omp chat provider name: `lemonade` (local) or `lemonade-<name>` (LAN). */
  provider: string;
  /** Companion omp judge provider name. */
  judgeProvider: string;
  baseUrl: string;
  /** Client credential sent as `Authorization: Bearer <key>` when set. */
  apiKey?: string;
  /** Env var to set when this server rejects an unauthenticated request. */
  keyEnvHint: string;
}

// Normalize a configured URL: a bare host gets http:// and the lemonade
// default port (`kitchen=192.168.1.50` -> `http://192.168.1.50:13305`), while
// an explicit scheme keeps its own default port (`https://lemon.lan` stays on
// 443 — bolting :13305 onto a TLS-proxied entry would break it). Trailing
// slashes are stripped so request paths never become `//v1/...`. Returns
// undefined for anything that is not an http(s) URL even after the repairs.
function normalizeBaseUrl(raw: string): string | undefined {
  let candidate = raw.trim();
  if (candidate === "") return undefined;
  const bareHost = !/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate);
  if (bareHost) candidate = `http://${candidate}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (bareHost && !url.port) url.port = String(DEFAULT_LEMONADE_PORT);
    const path = url.pathname.replace(/\/+$/, "");
    return url.origin + path;
  } catch {
    return undefined;
  }
}

// LEMONADE_LAN_SERVERS: comma- or whitespace-separated `name=url` pairs.
// Names become provider suffixes and probe selectors, so they are lowercased
// and restricted to [a-z][a-z0-9_-] (no `/`, `:`, or space can leak into a
// `provider/model` spec). A key-protected server's key is read from
// LEMONADE_LAN_<NAME>_API_KEY. Bad pairs warn and skip; duplicate names keep
// the first.
function parseLanServers(warn: (message: string) => void): LemonadeServer[] {
  const servers: LemonadeServer[] = [];
  const raw = process.env.LEMONADE_LAN_SERVERS?.trim();
  if (!raw) return servers;
  for (const pair of raw.split(/[\s,]+/)) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      warn(`lemonade-provider: ignoring LEMONADE_LAN_SERVERS entry "${pair}" (expected name=url).`);
      continue;
    }
    const name = pair.slice(0, eq).trim().toLowerCase();
    const value = pair.slice(eq + 1).trim();
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
      warn(`lemonade-provider: ignoring LEMONADE_LAN_SERVERS name "${name}" (must match [a-z][a-z0-9_-]*).`);
      continue;
    }
    if (name === LOCAL_SERVER_NAME) {
      warn(`lemonade-provider: "${LOCAL_SERVER_NAME}" names the local server; configure it via LEMONADE_BASE_URL.`);
      continue;
    }
    const baseUrl = normalizeBaseUrl(value);
    if (baseUrl === undefined) {
      warn(`lemonade-provider: ignoring LEMONADE_LAN_SERVERS entry "${pair}" (not an http(s) URL).`);
      continue;
    }
    if (servers.some((s) => s.name === name)) {
      warn(`lemonade-provider: ignoring duplicate LEMONADE_LAN_SERVERS name "${name}".`);
      continue;
    }
    servers.push({
      name,
      provider: `lemonade-${name}`,
      judgeProvider: `lemonade-${name}-judge`,
      baseUrl,
      apiKey: readEnvKey(lanKeyEnvName(name)),
      keyEnvHint: lanKeyEnvName(name),
    });
  }
  return servers;
}

// The local base URL keeps the legacy lenient behavior (only trailing-slash
// stripping) if the override is set to something URL-parseable repairs
// cannot handle; otherwise the same normalization LAN entries get applies.
const localOverride = process.env.LEMONADE_BASE_URL;
const LOCAL_BASE_URL =
  localOverride === undefined || localOverride.trim() === ""
    ? `http://localhost:${DEFAULT_LEMONADE_PORT}`
    : (normalizeBaseUrl(localOverride) ?? localOverride.trim().replace(/\/+$/, ""));

// Key for the local server. Lemonade's own clients prefer
// LEMONADE_ADMIN_API_KEY, but this extension only touches regular API
// endpoints, so it prefers the least-privileged LEMONADE_API_KEY and falls
// back to the admin key only when the standard key is unset.
const LOCAL_API_KEY =
  readEnvKey("LEMONADE_API_KEY") ?? readEnvKey("LEMONADE_ADMIN_API_KEY");

// Per-probe wall-clock budget. Generous because probing a cold model
// JIT-loads its GGUF first (observed 90s+ on a 30GB box); models that
// exceed it are skipped, not force-loaded.
const PROBE_TIMEOUT_MS = 120_000;

// Output cap when the server reports none, the ceiling for a derived cap, and
// the input room a derived cap leaves behind.
//
// lemonade publishes a completion cap (`max_output_tokens` plus the
// `max_completion_tokens` alias) only for cloud-recipe models, where it copies
// the upstream provider's limits. Local llama.cpp/FLM models report nothing:
// GGUF metadata carries only the trained context, llama.cpp starts at
// n_predict:-1, and the server injects no default, so a local model's real
// ceiling is its window minus the prompt. Hence: prefer the reported cap,
// otherwise leave the prompt some headroom so a small-window model never
// advertises an output cap that fills its own window, and keep the default
// ceiling so a 256K-window model cannot turn a runaway generation into hours of
// local decoding.
const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const MIN_MAX_OUTPUT_TOKENS = 1_024;
const INPUT_HEADROOM_TOKENS = 8_192;

const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

function resolveMaxTokens(entry: LemonadeModelEntry, contextWindow: number): number {
  const reported = positiveInt(entry.max_output_tokens) ?? positiveInt(entry.max_completion_tokens);
  const derived = Math.max(
    MIN_MAX_OUTPUT_TOKENS,
    Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextWindow - INPUT_HEADROOM_TOKENS),
  );
  // Never advertise more than the window, even for windows below the floor.
  return Math.max(1, Math.min(reported ?? derived, contextWindow));
}

interface LemonadeModelEntry {
  id: string;
  labels?: string[];
  recipe?: string;
  checkpoints?: Record<string, unknown>;
  checkpoint_status?: Array<{ type?: unknown; present?: unknown }>;
  context_length?: number;
  max_context_window?: number;
  // Emitted together, and only for `cloud`-recipe models (see resolveMaxTokens).
  max_output_tokens?: number;
  max_completion_tokens?: number;
}

// omp's canonical effort levels, in ladder order. `off` is not one of them:
// thinking-off rides reasoningDisableMode below, which lemonade accepts as
// reasoning_effort:"none".
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type EffortLevel = (typeof EFFORT_LEVELS)[number];

// server name -> model id -> verdict: true emits reasoning_content, false was
// probed and did not. Absent means never probed; the local server's bucket is
// keyed "local".
type ExtraReasoningBuckets = Record<string, Record<string, boolean>>;
// server name -> model id -> the effort levels that model's chat template
// implements (the full canonical set when every level is accepted). Absent
// for models whose template has never been probed.
type ExtraReasoningLadders = Record<string, Record<string, EffortLevel[]>>;

interface ExtraReasoningFile {
  servers?: Record<string, unknown>;
  // Legacy flat map (single-server era); read only when `servers` is absent
  // and migrated into the "local" bucket. Never written back.
  extraReasoning?: Record<string, unknown>;
  // Per-server effort ladders learned by /lemonade-probe, keyed like
  // `servers`. Absent means no model there has been probed yet, so every
  // reasoner keeps the default ladder until a probe records its real one.
  ladders?: Record<string, unknown>;
}

// Keep only boolean verdicts; other values in a hand-edited file are dropped.
const filterVerdicts = (map: unknown): Record<string, boolean> | undefined => {
  if (map === null || typeof map !== "object" || Array.isArray(map)) return undefined;
  const verdicts = Object.fromEntries(
    Object.entries(map).filter(([, value]) => typeof value === "boolean"),
  ) as Record<string, boolean>;
  return Object.keys(verdicts).length > 0 ? verdicts : undefined;
};

// Same narrowing for ladders: drop unknown IDs and any level outside
// omp's canonical set, so a hand-edited or stale list cannot advertise a
// level the server would reject.
const filterLadders = (map: unknown): Record<string, EffortLevel[]> | undefined => {
  if (map === null || typeof map !== "object" || Array.isArray(map)) return undefined;
  const out: Record<string, EffortLevel[]> = {};
  for (const [id, value] of Object.entries(map)) {
    if (!Array.isArray(value)) continue;
    const levels = EFFORT_LEVELS.filter((level) => value.includes(level));
    if (levels.length > 0) out[id] = levels;
  }
  return out;
};

// Missing file is the normal fresh-checkout path: label-only detection.
// A corrupt file warns once and also degrades to label-only detection.
function loadExtraReasoning(
  dir: string,
  warn: (message: string) => void,
): { buckets: ExtraReasoningBuckets; ladders: ExtraReasoningLadders } {
  const buckets: ExtraReasoningBuckets = {};
  const ladders: ExtraReasoningLadders = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "extra-reasoning.local.json"), "utf8"));
    // Narrow the parsed shape instead of casting; a malformed file degrades
    // to label-only detection.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { buckets, ladders };
    }
    const file = parsed as ExtraReasoningFile;
    if ("servers" in file && file.servers !== null && typeof file.servers === "object") {
      for (const [name, map] of Object.entries(file.servers)) {
        const filtered = filterVerdicts(map);
        if (filtered) buckets[name] = filtered;
      }
    } else if ("extraReasoning" in file) {
      // Legacy single-server format: everything was the local server.
      const local = filterVerdicts(file.extraReasoning);
      if (local) buckets[LOCAL_SERVER_NAME] = local;
    }
    // Ladders ride alongside `servers` in the same file, so they survive the
    // legacy shape too: an absent key simply narrows nothing.
    if (file.ladders !== null && typeof file.ladders === "object") {
      for (const [name, map] of Object.entries(file.ladders)) {
        const filtered = filterLadders(map);
        if (filtered) ladders[name] = filtered;
      }
    }
    return { buckets, ladders };
  } catch (error: unknown) {
    const isMissingFile =
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    // Corrupt or unreadable file: warn; a missing file is the normal
    // fresh-checkout path and stays silent.
    if (!isMissingFile) {
      warn(`lemonade-provider: failed to read extra-reasoning.local.json: ${String(error)}`);
    }
    return { buckets, ladders };
  }
}

// Element boundary check for /v1/models: `id` is the only field read
// unconditionally.
const isModelEntry = (value: unknown): value is LemonadeModelEntry =>
  typeof value === "object" && value !== null && "id" in value && typeof value.id === "string";

type ModelListResult =
  | { ok: true; entries: LemonadeModelEntry[]; validCatalog: boolean }
  | { ok: false; error: string };

// Shared /v1/models read for discovery and /lemonade-probe; never throws so
// callers keep their own logging surface (pi.logger vs ctx.ui.notify).
async function fetchModelList(
  baseUrl: string,
  apiKey?: string,
  keyHint?: string,
): Promise<ModelListResult> {
  try {
    const response = await fetch(`${baseUrl}/v1/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // A keyless request against a gated server is the common
      // misconfiguration; name the env var instead of logging a bare 401.
      const gated =
        !apiKey && (response.status === 401 || response.status === 403) && keyHint
          ? ` — server requires an API key; set ${keyHint}`
          : "";
      return { ok: false, error: `/v1/models returned HTTP ${response.status}${gated}` };
    }
    const payload: unknown = await response.json();
    // Runtime-narrow the wire shape; per-entry fields stay optional and are
    // read with ?. downstream.
    if (payload === null || typeof payload !== "object" || !("data" in payload)) {
      // No `data` array: malformed/unexpected catalog. Mark invalid so the
      // caller does not treat an empty list as a real, model-free server.
      return { ok: true, entries: [], validCatalog: false };
    }
    const data = payload.data;
    return {
      ok: true,
      entries: Array.isArray(data) ? data.filter(isModelEntry) : [],
      // A present `data` array — even an empty one — is a trustworthy read, so
      // pruning is safe. A missing or non-array one is not.
      validCatalog: Array.isArray(data),
    };
  } catch (error: unknown) {
    return { ok: false, error: `cannot reach ${baseUrl}: ${String(error)}` };
  }
}

// Lemonade serves POST /v1/systemone only for llamacpp/flm models carrying
// both `classification` and `systemone` labels (missing either is a 400 before
// load). Proxies that omit `recipe` are allowed through; unsupported explicit
// recipes are skipped. Chat and SystemOne rows are mutually exclusive so a
// catalog entry never produces duplicate provider/id rows.
const isSystemOne = (m: LemonadeModelEntry): boolean =>
  (m.labels?.includes("systemone") ?? false) &&
  (m.labels?.includes("classification") ?? false) &&
  (m.recipe === undefined || m.recipe === "llamacpp" || m.recipe === "flm");
const isChat = (m: LemonadeModelEntry): boolean =>
  (m.labels?.includes("chat") ?? false) && !isSystemOne(m);
const hasReasoningLabel = (m: LemonadeModelEntry): boolean => m.labels?.includes("reasoning") ?? false;

// Vision capability for SystemOne models. Custom /v1/pull registrations often
// omit the `vision` label even when registered with a multimodal projector,
// so derive image input from:
// 1. explicit `vision` label,
// 2. the FLM recipe (SystemOne-gated FLM decision models read images without mmproj),
// 3. an `mmproj` checkpoint whose status (when reported) is present.
function hasSystemOneVision(m: LemonadeModelEntry): boolean {
  if (m.labels?.includes("vision")) return true;
  if (m.recipe === "flm") return true;
  if (Array.isArray(m.checkpoint_status)) {
    const mmprojStatus = m.checkpoint_status.find(
      (entry) => typeof entry === "object" && entry !== null && entry.type === "mmproj",
    );
    if (mmprojStatus !== undefined) {
      if (mmprojStatus.present === false) return false;
      if (mmprojStatus.present === true) return true;
    }
  }
  return (
    m.checkpoints !== null &&
    typeof m.checkpoints === "object" &&
    !Array.isArray(m.checkpoints) &&
    typeof m.checkpoints.mmproj === "string" &&
    m.checkpoints.mmproj.trim() !== ""
  );
}

// The ladder advertised when a model's chat template has not been probed:
// omp's canonical middle rungs. Some templates implement only part of it —
// Qwen4-35B-A3B-GGUF's rejects `medium` outright — so a narrowed ladder
// learned by /lemonade-probe wins whenever one exists for that model.
const DEFAULT_EFFORTS = ["low", "medium", "high"] as const;

// Map one lemonade catalog entry onto omp model metadata, with `bucket` the
// extra-reasoning set for the server that reported it and `ladder` the effort
// levels that model's chat template implements, once learned.
function mapModel(
  m: LemonadeModelEntry,
  bucket: Record<string, boolean>,
  ladder?: readonly EffortLevel[],
) {
  // `context_length` is the effective window: the loaded ctx_size, else
  // the configured one, else the static maximum (server.cpp
  // resolve_context_length). Lemonade auto-tunes ctx_size to the memory
  // left for the KV cache and omp's own openai-compat discovery maps the
  // same field, so this is the value the server will actually serve;
  // max_context_window is only the model's ceiling, and 128000 the last
  // resort when the server reports neither field.
  const context =
    positiveInt(m.context_length) ?? positiveInt(m.max_context_window) ?? 128000;
  // The "reasoning" label is authoritative when present, but models in
  // extra-reasoning.local.json were probed to emit reasoning_content
  // without it. Both accept reasoning_effort:"none" as a hard off, so
  // the ladder and the off->none mapping apply to them. Unknown future
  // models default to the server label only; probe them with
  // /lemonade-probe.
  const isReasoning = hasReasoningLabel(m) || bucket[m.id] === true;
  // A narrowed ladder may have dropped medium, so the default has to follow
  // it onto a rung the template implements: advertising a level the template
  // lacks makes every request at that level a 400, the default included.
  const efforts: readonly EffortLevel[] = ladder ?? DEFAULT_EFFORTS;
  const defaultLevel: EffortLevel = efforts.includes("medium")
    ? "medium"
    : (efforts.includes("high") ? "high" : efforts[efforts.length - 1]!);
  return {
    id: m.id,
    name: m.id,
    api: "openai-completions" as const,
    reasoning: isReasoning,
    input: ["text" as const, ...(m.labels?.includes("vision") ? (["image"] as const) : [])],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: context,
    maxTokens: resolveMaxTokens(m, context),
    // reasoningDisableMode "none-effort" makes thinking-off send
    // reasoning_effort:"none", the hard reasoning-off lemonade
    // (llama.cpp-backed) understands; graded levels forward verbatim.
    ...(isReasoning
      ? {
          thinking: {
            mode: "effort" as const,
            efforts,
            defaultLevel,
          },
          compat: { reasoningDisableMode: "none-effort" as const },
        }
      : {}),
  };
}

// Map one Lemonade SystemOne catalog entry onto an omp native `judge` model.
// Lemonade's POST /v1/systemone expects the standard System One body with
// optional top-level `images` data URLs, which matches omp's `nace-systemone`
// adapter (unlike `typesafe`'s assets + TypeSafe-Danger-Zone-Images format).
// The companion judge provider supplies the server root, so the adapter's
// `/v1/systemone` suffix produces Lemonade's decision endpoint.
// Custom registrations can omit context metadata; use a conservative 32K
// decision-model window rather than the chat default of 128K.
const SYSTEMONE_DEFAULT_CONTEXT = 32_768;
function mapSystemOneModel(m: LemonadeModelEntry) {
  const context =
    positiveInt(m.context_length) ??
    positiveInt(m.max_context_window) ??
    SYSTEMONE_DEFAULT_CONTEXT;
  const vision = hasSystemOneVision(m);
  return {
    id: m.id,
    name: m.id,
    api: "nace-systemone" as const,
    kind: "judge" as const,
    reasoning: false,
    input: ["text" as const, ...(vision ? (["image"] as const) : [])],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: context,
    maxTokens: resolveMaxTokens(m, context),
  };
}

// Narrow a chat-completion payload to "first choice emitted non-empty
// reasoning_content" without an unchecked cast; OpenAI-compatible servers
// return { choices: [{ message: { reasoning_content?: string } }] }.
function carriesReasoningContent(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("choices" in payload)) return false;
  const choices = payload.choices;
  if (!Array.isArray(choices)) return false;
  const first = choices[0];
  if (typeof first !== "object" || first === null || !("message" in first)) return false;
  const message = first.message;
  if (typeof message !== "object" || message === null || !("reasoning_content" in message)) return false;
  return typeof message.reasoning_content === "string" && message.reasoning_content !== "";
}

// Whether a probe completion emitted any output at all. The "no reasoning
// content" verdict is only trustworthy when this is true: lemonade relays
// some backend failures (e.g. a context-size 400 from llama.cpp) as HTTP
// 200 with zero delta parts, so a payload with neither content nor
// reasoning_content is an unknown outcome, not a negative probe result.
function completionEmittedContent(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("choices" in payload)) return false;
  const choices = payload.choices;
  if (!Array.isArray(choices)) return false;
  const first = choices[0];
  if (typeof first !== "object" || first === null || !("message" in first)) return false;
  const message = first.message;
  if (typeof message !== "object" || message === null) return false;
  if ("content" in message && typeof message.content === "string" && message.content !== "") {
    return true;
  }
  return (
    "reasoning_content" in message &&
    typeof message.reasoning_content === "string" &&
    message.reasoning_content !== ""
  );
}

// Servers reject an unsupported reasoning_effort with a 400 that names the
// levels they do implement, in several wordings:
//   reasoning_effort "medium" is not supported by the chat template,
//   supported levels: low, high, xhigh
//   Supported efforts are xhigh, high, low and off
//   reasoning_effort must be none, minimal, low, medium, high, xhigh, or max
const EFFORT_LIST_PATTERNS = [
  /supported\s+(?:levels|efforts|values)(?:\s+are)?\s*:?\s*([a-z][^\n.]*)/i,
  /(?:reasoning_effort\s+)?must\s+be\s+(?:one\s+of\s+)?([a-z][^\n.]*)/i,
  /(?:one\s+of|allowed\s+values|valid\s+values)\s*:?\s*([a-z][^\n.]*)/i,
];

// Pull the named levels out of that rejection, in omp's canonical order.
// "off"/"none" are dropped: thinking-off is not a ladder rung, it rides
// reasoningDisableMode. Undefined when the message names nothing
// recognizable, so the caller keeps probing rather than guessing.
function parseTemplateEffortLevels(message: string): EffortLevel[] | undefined {
  for (const pattern of EFFORT_LIST_PATTERNS) {
    const match = pattern.exec(message);
    if (match === null) continue;
    const tokens = match[1]
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((token) => token !== "");
    const levels = EFFORT_LEVELS.filter((level) => tokens.includes(level));
    if (levels.length > 0) return [...levels];
  }
  return undefined;
}

// The message of an error body, read for a rejection relayed as JSON.
// Narrowed with `in` rather than a cast: a success payload yields undefined.
// Handles lemonade's OpenAI-shaped `error.message`, a bare `error` string,
// and top-level `message`/`detail` fields.
function completionErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  if ("error" in payload) {
    const error: unknown = payload.error;
    if (typeof error === "string" && error !== "") return error;
    if (typeof error === "object" && error !== null && "message" in error) {
      const message: unknown = error.message;
      if (typeof message === "string" && message !== "") return message;
    }
  }
  if ("message" in payload && typeof payload.message === "string" && payload.message !== "") {
    return payload.message;
  }
  if ("detail" in payload && typeof payload.detail === "string" && payload.detail !== "") {
    return payload.detail;
  }
  return undefined;
}

interface EffortProbeResult {
  status: number;
  accepted: boolean;
  errorText?: string;
}

// One cheap completion request carrying `reasoning_effort`. A 2xx response
// with no error body means the server accepted the value; anything else
// returns the best error text available (JSON message or plain body) so the
// caller can parse a supported-level enumeration out of it.
async function probeEffort(
  server: LemonadeServer,
  modelId: string,
  effort: string,
): Promise<EffortProbeResult> {
  const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(server.apiKey ? { Authorization: `Bearer ${server.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "Reply with exactly: ok" }],
      reasoning_effort: effort,
      max_tokens: 16,
    }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const rawText = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    payload = undefined;
  }
  const message = completionErrorMessage(payload);
  if (response.ok && message === undefined) {
    // A 2xx with no error body is only "accepted" when the completion
    // actually emitted content. lemonade relays backend rejections
    // (e.g. a template raise_exception for an unsupported
    // reasoning_effort) as HTTP 200 with an empty completion — the
    // status code is lost in the SSE relay (see README). Treating
    // that as acceptance would record a wrong ladder: the sentinel
    // would look "unvalidated" (default low/medium/high even when
    // medium 400s) or every per-level probe would look accepted
    // (all 6 levels recorded when the template rejects some).
    if (completionEmittedContent(payload)) {
      return { status: response.status, accepted: true };
    }
    return {
      status: response.status,
      accepted: false,
      errorText: "empty completion (backend rejection relayed as HTTP 200, status lost)",
    };
  }
  const errorText =
    message ?? (rawText.trim() !== "" ? rawText.trim() : undefined);
  return {
    status: response.status,
    accepted: false,
    ...(errorText === undefined ? {} : { errorText }),
  };
}

// An effort rejection can arrive as 400/422, or as a 500 from a Jinja
// template's raise_exception("Unknown reasoning_effort: ...") (seen on
// Inkling-2-Mini-GGUF). Other 500s (e.g. model load errors) are server
// failures, not verdicts on a level.
const isEffortRejection = (probe: EffortProbeResult): boolean =>
  probe.status === 400 ||
  probe.status === 422 ||
  (probe.errorText !== undefined && /reasoning[_ ]effort/i.test(probe.errorText));

function probeFailureDetail(probe: EffortProbeResult): string {
  const detail = probe.errorText?.replace(/\s+/g, " ").trim();
  if (detail === undefined || detail === "") return `HTTP ${probe.status}`;
  const snippet = detail.length > 160 ? `${detail.slice(0, 160)}…` : detail;
  return `HTTP ${probe.status}: ${snippet}`;
}

type LadderLearning = "changed" | "unchanged" | "failed";

// Learn one model's effort ladder and record it in `ladderBucket`. Sends an
// invalid sentinel first: accepting it means the template ignores
// reasoning_effort (no validation), so only the default ladder is safe;
// rejecting it with a named set records that set; any other effort rejection
// falls back to probing each canonical level. Transport/server failures keep
// the existing ladder (or default) and leave the model to be retried.
async function learnEffortLadder(
  server: LemonadeServer,
  modelId: string,
  ladderBucket: Record<string, EffortLevel[]>,
  notify: (message: string, level: "info" | "warning") => void,
): Promise<LadderLearning> {
  let levels: EffortLevel[] | undefined;
  let unvalidated = false;
  let failure: string | undefined;
  try {
    const sentinel = await probeEffort(server, modelId, "__invalid_effort__");
    if (sentinel.accepted) {
      levels = [...DEFAULT_EFFORTS];
      unvalidated = true;
    } else {
      const namedFrom = (errorText?: string) =>
        errorText === undefined ? undefined : parseTemplateEffortLevels(errorText);
      let named = namedFrom(sentinel.errorText);
      if (named !== undefined) {
        levels = named;
      } else if (isEffortRejection(sentinel)) {
        const accepted = new Set<EffortLevel>();
        for (const level of EFFORT_LEVELS) {
          const probe = await probeEffort(server, modelId, level);
          if (probe.accepted) {
            accepted.add(level);
            continue;
          }
          const fromLevel = namedFrom(probe.errorText);
          if (fromLevel !== undefined) {
            levels = fromLevel;
            break;
          }
          if (isEffortRejection(probe)) {
            // Rejective status without an enumerable list: this level alone
            // is unsupported, keep probing the rest.
            continue;
          }
          failure = probeFailureDetail(probe);
          break;
        }
        if (failure === undefined && levels === undefined) {
          levels = EFFORT_LEVELS.filter((level) => accepted.has(level));
        }
      } else {
        failure = probeFailureDetail(sentinel);
      }
    }
  } catch (error: unknown) {
    failure = String(error);
  }
  if (failure !== undefined) {
    notify(
      `  [${server.name}] ${modelId}: ladder probe failed (${failure}), keeping ${ladderBucket[modelId] ? "the recorded ladder" : "the default ladder"}`,
      "warning",
    );
    return "failed";
  }
  if (levels === undefined || levels.length === 0) {
    notify(
      `  [${server.name}] ${modelId}: every effort level was rejected without naming a supported set, keeping ${ladderBucket[modelId] ? "the recorded ladder" : "the default ladder"}`,
      "warning",
    );
    return "failed";
  }
  const previous = ladderBucket[modelId];
  const changed = previous === undefined || previous.join(",") !== levels.join(",");
  ladderBucket[modelId] = [...levels];
  const detail = unvalidated
    ? `does not validate reasoning_effort; default ladder is ${levels.join(", ")}`
    : `template implements ${levels.join(", ")}`;
  notify(
    `  [${server.name}] ${modelId}: ${detail}${changed ? ", recording it" : " (unchanged)"}`,
    "info",
  );
  return changed ? "changed" : "unchanged";
}

export default function lemonadeProvider(pi: ExtensionAPI) {
  const warn = (message: string) => pi.logger?.warn?.(message);
  const servers: LemonadeServer[] = [
    {
      name: LOCAL_SERVER_NAME,
      provider: "lemonade",
      judgeProvider: "lemonade-judge",
      baseUrl: LOCAL_BASE_URL,
      apiKey: LOCAL_API_KEY,
      keyEnvHint: "LEMONADE_API_KEY (or LEMONADE_ADMIN_API_KEY)",
    },
    ...parseLanServers(warn),
  ];

  // extra-reasoning.local.json lives beside the real source file (realpath
  // follows the ~/.omp/agent/extensions install symlink), so it stays in the
  // repo checkout rather than the symlink directory.
  const dir = realpathSync(dirname(fileURLToPath(import.meta.url)));
  const { buckets, ladders } = loadExtraReasoning(dir, warn);

  const chatProviderNames = new Set<string>();
  for (const server of servers) {
    chatProviderNames.add(server.provider);
  }

  for (const server of servers) {
    const apiKey = server.apiKey ?? "LEMONADE_API_KEY_PLACEHOLDER";
    const fetchCatalogEntries = async (): Promise<LemonadeModelEntry[] | undefined> => {
      const result = await fetchModelList(server.baseUrl, server.apiKey, server.keyEnvHint);
      if (!result.ok) {
        warn(`[${server.name}] ${result.error}`);
        return undefined;
      }
      if (!result.validCatalog) {
        warn(`[${server.name}] /v1/models response had no data array; roster may be stale or empty.`);
        return undefined;
      }
      return result.entries;
    };

    pi.registerProvider(server.provider, {
      baseUrl: `${server.baseUrl}/v1`,
      api: "openai-completions",
      // omp extensions require a credential field for custom providers.
      // Keyless servers (the common case) get a harmless placeholder that
      // lemonade ignores; a configured key is passed literally — per omp's
      // extension docs a registered apiKey overrides any stored /login
      // credential, and both chat and judgment transports send it as
      // `Authorization: Bearer <key>`.
      apiKey,
      fetchDynamicModels: async () => {
        const entries = await fetchCatalogEntries();
        if (entries === undefined) return [];
        const bucket = buckets[server.name] ?? {};
        return entries
          .filter(isChat)
          .map((m) => mapModel(m, bucket, ladders[server.name]?.[m.id]));
      },
    });

    if (chatProviderNames.has(server.judgeProvider)) {
      warn(`lemonade-provider: skipping SystemOne provider "${server.judgeProvider}" for ${server.name}; provider name collision.`);
      continue;
    }
    pi.registerProvider(server.judgeProvider, {
      baseUrl: server.baseUrl,
      api: "nace-systemone",
      apiKey,
      fetchDynamicModels: async () => {
        const entries = await fetchCatalogEntries();
        if (entries === undefined) return [];
        return entries
          .filter(isSystemOne)
          .map((m) => mapSystemOneModel(m));
      },
    });
  }

  // /lemonade-probe [name ...] [--all]: behavioral detection for unlabeled
  // reasoners and chat-template effort ladders. With no server names it walks
  // every configured server; with names it probes only those (`local` plus
  // the LAN names). Per server it sequentially probes chat models that lack
  // the "reasoning" label (and are not already listed for that server) with a
  // tiny completion request; models whose response carries reasoning_content
  // are added to that server's bucket in extra-reasoning.local.json, and
  // entries for models no longer on that server are pruned. Reasoning models
  // without a recorded ladder are probed once and their real effort set
  // saved, so re-runs skip them; `--all` re-probes already-recorded models
  // (both reasoning verdicts and ladders). Cold models JIT-load on first
  // probe, so this can take a while; failures are skipped, never fatal. Run
  // `omp models refresh <provider>` afterwards.
  pi.registerCommand("lemonade-probe", {
    description:
      "Probe lemonade chat servers' models for unlabeled reasoning support and effort ladders (pass --all to re-probe recorded models)",
    handler: async (args, ctx) => {
      const tokens = (args ?? "")
        .trim()
        .split(/[\s,]+/)
        .filter((token) => token !== "");
      const forceAll = tokens.some((token) => token.toLowerCase() === "--all");
      const selection = tokens
        .filter((token) => token.toLowerCase() !== "--all")
        .map((token) => token.toLowerCase());

      let targets: LemonadeServer[];
      if (selection.length === 0) {
        targets = servers;
      } else {
        const byName = new Map(servers.map((s) => [s.name, s]));
        const unknown = selection.filter((name) => !byName.has(name));
        if (unknown.length > 0) {
          ctx.ui.notify(
            `lemonade-probe: unknown server(s): ${unknown.join(", ")} — known: ${servers.map((s) => s.name).join(", ")}.`,
            "error",
          );
          return;
        }
        targets = [...new Set(selection)].map((name) => byName.get(name)!);
      }

      let addedTotal = 0;
      let nonReasoningTotal = 0;
      let changedVerdicts = 0;
      let removedTotal = 0;
      let ladderTotal = 0;
      const touchedProviders = new Set<string>();

      for (const server of targets) {
        ctx.ui.notify(`lemonade-probe [${server.name}]: fetching model list...`, "info");
        const result = await fetchModelList(server.baseUrl, server.apiKey, server.keyEnvHint);
        if (!result.ok) {
          // Unreachable server: skip it entirely — its bucket is neither
          // pruned (that would empty it on a transient failure) nor probed.
          ctx.ui.notify(`lemonade-probe [${server.name}]: ${result.error}`, "warning");
          continue;
        }

        // A malformed /v1/models (no data array) yields an empty, untrustworthy
        // list. Refuse to prune rather than wiping the local list on a bad read;
        // a genuinely empty catalog (empty array) is trustworthy and prunes.
        if (!result.validCatalog) {
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: /v1/models response had no data array; pruned nothing and have nothing to probe.`,
            "warning",
          );
          continue;
        }

        const bucket = (buckets[server.name] ??= {});
        const ladderBucket = (ladders[server.name] ??= {});

        // Drop stale keys: a model removed from the chat catalog, or
        // re-registered as SystemOne, drops out of the chat roster. Prune first
        // so removal is tracked even when nothing new is to be probed. Only
        // this server's maps are touched: the same model ID on another server
        // keeps its own verdict and ladder.
        const onServer = new Set(result.entries.filter(isChat).map((m) => m.id));
        const staleIds = Object.keys(bucket).filter((id) => !onServer.has(id));
        for (const id of staleIds) delete bucket[id];
        // Effort ladders are pruned by the same rule: a learned ladder for a
        // model that left the server is dead weight, and one kept for a model
        // that came back under a different template would be wrong.
        const staleLadders = Object.keys(ladderBucket).filter((id) => !onServer.has(id));
        for (const id of staleLadders) delete ladderBucket[id];
        const removedNow = staleIds.length + staleLadders.length;
        removedTotal += removedNow;
        if (removedNow > 0) {
          touchedProviders.add(server.provider);
          const parts = [
            staleIds.length > 0 ? `${staleIds.length} reasoning verdict(s)` : "",
            staleLadders.length > 0 ? `${staleLadders.length} effort ladder(s)` : "",
          ].filter((part) => part !== "");
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: removed stale ${parts.join(" and ")} for model(s) no longer on the chat roster.`,
            "info",
          );
        }

        const systemOneModels = result.entries.filter(isSystemOne);
        if (systemOneModels.length > 0) {
          // A chat ID re-registered as SystemOne needs both cached rosters
          // refreshed: chat state is pruned and the judge row is new.
          if (
            (staleIds.length > 0 || staleLadders.length > 0) &&
            !chatProviderNames.has(server.judgeProvider)
          ) {
            touchedProviders.add(server.judgeProvider);
          }
          const summary = systemOneModels
            .map((m) => `${m.id}${hasSystemOneVision(m) ? " (vision)" : ""}`)
            .join(", ");
          const judgeStatus = chatProviderNames.has(server.judgeProvider)
            ? `judge provider ${server.judgeProvider} skipped due to name collision`
            : `registered as judge models on ${server.judgeProvider}`;
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: detected ${systemOneModels.length} SystemOne decision model(s): ${summary} — ${judgeStatus}; skipped by chat reasoning probes.`,
            "info",
          );
        }

        const unlabeled = result.entries.filter(
          (m) => isChat(m) && !hasReasoningLabel(m) && (forceAll || bucket[m.id] === undefined),
        );
        const ladderProbedNow = new Set<string>();
        const notify = (message: string, level: "info" | "warning") =>
          ctx.ui.notify(message, level);
        const learnLadder = async (modelId: string): Promise<void> => {
          ladderProbedNow.add(modelId);
          const outcome = await learnEffortLadder(server, modelId, ladderBucket, notify);
          if (outcome === "changed") {
            ladderTotal += 1;
            touchedProviders.add(server.provider);
          }
        };

        if (unlabeled.length === 0 && staleIds.length === 0 && staleLadders.length === 0) {
          // Nothing to do, but do NOT `continue`: effort ladders are learned
          // for reasoning-labeled models too, and a server whose catalog is
          // entirely labeled reasoners would otherwise never narrow one.
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: no unlabeled models to probe and no stale entries to remove.`,
            "info",
          );
        }

        if (unlabeled.length > 0) {
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: probing ${unlabeled.length} model(s) sequentially — cold models load on first use and can take minutes each.`,
            "info",
          );
          for (const model of unlabeled) {
            try {
              const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...(server.apiKey ? { Authorization: `Bearer ${server.apiKey}` } : {}),
                },
                body: JSON.stringify({
                  model: model.id,
                  messages: [
                    { role: "user", content: "What is 17*23? Think briefly then answer." },
                  ],
                  max_tokens: 512,
                }),
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
              });
              if (!response.ok) {
                ctx.ui.notify(`  [${server.name}] ${model.id}: HTTP ${response.status}, skipping`, "warning");
                continue;
              }
              const payload: unknown = await response.json();
              if (carriesReasoningContent(payload)) {
                const changed = bucket[model.id] !== true;
                bucket[model.id] = true;
                if (changed) {
                  addedTotal += 1;
                  changedVerdicts += 1;
                  touchedProviders.add(server.provider);
                }
                ctx.ui.notify(
                  `  [${server.name}] ${model.id}: reasoning detected${changed ? "" : " (unchanged)"}`,
                  "info",
                );
                // Learn the ladder immediately while this model is loaded,
                // instead of loading it a second time in the ladder pass.
                if (forceAll || ladderBucket[model.id] === undefined) {
                  await learnLadder(model.id);
                }
              } else if (completionEmittedContent(payload)) {
                const changed = bucket[model.id] !== false;
                if (changed) {
                  bucket[model.id] = false;
                  nonReasoningTotal += 1;
                  changedVerdicts += 1;
                  touchedProviders.add(server.provider);
                  delete ladderBucket[model.id];
                }
                ctx.ui.notify(
                  `  [${server.name}] ${model.id}: no reasoning content${changed ? "" : " (unchanged)"}`,
                  "info",
                );
              } else {
                // HTTP 200 but no output: lemonade may be masking a backend
                // error, so the probe result is unknown, not "no reasoning".
                ctx.ui.notify(
                  `  [${server.name}] ${model.id}: HTTP 200 with empty completion (lemonade may be masking an upstream error), skipping`,
                  "warning",
                );
              }
            } catch (error: unknown) {
              ctx.ui.notify(`  [${server.name}] ${model.id}: probe failed (${String(error)}), skipping`, "warning");
            }
          }
        }
        // Effort ladders for reasoning-labeled models (and detected models
        // when re-probing with --all). Newly detected reasoners already had
        // their ladder learned inline during the detection pass.
        const needLadder = result.entries.filter(
          (m) =>
            isChat(m) &&
            (hasReasoningLabel(m) || bucket[m.id] === true) &&
            !ladderProbedNow.has(m.id) &&
            (forceAll || ladderBucket[m.id] === undefined),
        );
        if (needLadder.length > 0) {
          ctx.ui.notify(
            `lemonade-probe [${server.name}]: checking effort ladders on ${needLadder.length} reasoning model(s)...`,
            "info",
          );
          for (const model of needLadder) {
            await learnLadder(model.id);
          }
        }

      }

      // Buckets and ladders for servers not configured in this environment
      // (a LAN entry removed from LEMONADE_LAN_SERVERS, or an env-less shell)
      // can never be pruned: there is no catalog to check them against. Report
      // instead of delete — the next run with the server configured prunes them
      // properly, and an env-less shell must not destroy still-valid data.
      const orphaned = [...new Set([...Object.keys(buckets), ...Object.keys(ladders)])].filter(
        (name) => !servers.some((s) => s.name === name),
      );
      if (orphaned.length > 0) {
        ctx.ui.notify(
          `lemonade-probe: data exists for servers not configured here: ${orphaned.join(", ")} — re-add the server and run /lemonade-probe to prune, or delete the entries by hand.`,
          "info",
        );
      }

      if (changedVerdicts > 0 || removedTotal > 0 || ladderTotal > 0) {
        // Drop emptied buckets so the file stays tidy.
        for (const name of Object.keys(buckets)) {
          if (Object.keys(buckets[name]!).length === 0) delete buckets[name];
        }
        for (const name of Object.keys(ladders)) {
          if (Object.keys(ladders[name]!).length === 0) delete ladders[name];
        }
        const file = {
          servers: buckets,
          ...(Object.keys(ladders).length > 0 ? { ladders } : {}),
        };
        const path = join(dir, "extra-reasoning.local.json");
        writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
        const refresh = [...touchedProviders].map((p) => `omp models refresh ${p}`).join(" / ");
        const parts = [
          addedTotal > 0 ? `${addedTotal} reasoning model(s) added` : "",
          nonReasoningTotal > 0 ? `${nonReasoningTotal} non-reasoning verdict(s) recorded` : "",
          removedTotal > 0 ? `${removedTotal} stale model(s) removed` : "",
          ladderTotal > 0 ? `${ladderTotal} effort ladder(s) recorded` : "",
        ].filter((part) => part !== "");
        ctx.ui.notify(
          `lemonade-probe: wrote ${path} — ${parts.join(", ")}. Run \`${refresh}\` (or restart omp) to apply.`,
          "info",
        );
      } else {
        ctx.ui.notify("lemonade-probe: no new verdicts or ladder changes recorded.", "info");
      }
    },
  });
}
