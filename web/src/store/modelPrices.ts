// Community price hints from LiteLLM's public model price table.
//
// The user picks CPA provider models in the key form. Each selected
// ModelRule has an `alias` equal to the upstream `target_model` name. We offer an
// optional "recommend" affordance per row: if LiteLLM's table has a matching model
// entry, the user can one-click fill that row's input/output/cache-read prices
// (per million tokens).
//
// Design decisions (agreed with the user):
//   - DO NOT pre-fill. Prices stay 0 until the user explicitly clicks "recommend".
//   - Front-end fetches the raw JSON directly (no backend route, nothing embedded
//     in the .so). Cached in sessionStorage with a 24h TTL.
//   - Match `target_model` against LiteLLM top-level keys, case-insensitive. No
//     provider second-pass, no fuzzy/substring matching. Miss → no recommend.
//   - Map LiteLLM `input_cost_per_token`/`output_cost_per_token`/
//     `cache_read_input_token_cost` (per-token USD) to the form's per-million
//     fields by ×1e6. Missing fields → 0 (the form's "leave 0 = not billed"
//     semantic). Partial hit is still a hit.
//   - Clicking "recommend" OVERWRITES all three fields of that row (replace
//     semantics, not fill-gaps).
//   - Silent degradation: if the fetch is in flight or failed, we simply don't
//     show a recommend button. The form is fully usable without it.

import { getSession } from "./session";

const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const CPAMP_PRICES_PATH = "/v0/management/model-prices";

// sessionStorage key + stamped cache envelope. Persists only for the tab's
// lifetime; window close clears it. Stale after TTL_MS.
const CACHE_KEY = "cpa-key-policy:litellm-prices";
const TTL_MS = 24 * 60 * 60 * 1000;

export interface PriceRow {
  input_price_per_million: number;
  output_price_per_million: number;
  cache_read_price_per_million: number;
}

// Lowercased model name → per-million price row. null entries mark models that
// exist in the catalog but carry no usable price info (so callers can
// distinguish "no such model" from "found, but no price" if needed).
export type PriceTable = Map<string, PriceRow>;

interface CacheEnvelope {
  fetchedAt: number;
  table: [string, PriceRow][];
}

// Per-token USD → per-million-token USD. Litellm stores costs as USD per single
// token; the form is USD per million tokens.
function perMillion(perToken: unknown): number {
  if (typeof perToken !== "number" || !Number.isFinite(perToken) || perToken < 0) {
    return 0;
  }
  return perToken * 1_000_000;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

interface LiteLLMEntry {
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  mode?: unknown;
}

// Parse the raw LiteLLM JSON into a price table. Skips non-objects and the
// `sample_spec` schema-template entry. Lowercases keys for case-insensitive
// matching. Any entry that has at least an input or output cost yields a row;
// missing components default to 0.
export function parseLiteLLM(raw: Record<string, unknown>): PriceTable {
  const table: PriceTable = new Map();
  for (const [key, value] of Object.entries(raw)) {
    if (key === "sample_spec") continue;
    if (!value || typeof value !== "object") continue;
    const e = value as LiteLLMEntry;
    const input = num(e.input_cost_per_token);
    const output = num(e.output_cost_per_token);
    const cacheRead = num(e.cache_read_input_token_cost);
    // An entry with no price fields at all carries no recommendation signal.
    if (input === 0 && output === 0 && cacheRead === 0) continue;
    table.set(key.toLowerCase(), {
      input_price_per_million: perMillion(e.input_cost_per_token),
      output_price_per_million: perMillion(e.output_cost_per_token),
      cache_read_price_per_million: perMillion(e.cache_read_input_token_cost),
    });
  }
  return table;
}

function readCache(): PriceTable | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const env = JSON.parse(raw) as CacheEnvelope;
    if (
      !env ||
      typeof env.fetchedAt !== "number" ||
      !Array.isArray(env.table)
    ) {
      return null;
    }
    if (Date.now() - env.fetchedAt > TTL_MS) return null;
    return new Map(env.table);
  } catch {
    return null;
  }
}

function writeCache(table: PriceTable): void {
  try {
    const env: CacheEnvelope = { fetchedAt: Date.now(), table: Array.from(table.entries()) };
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(env));
  } catch {
    /* sessionStorage may be unavailable (private mode); degrade silently */
  }
}

// In-memory memo so multiple KeyForm mounts in one tab share a single fetch
// without re-reading sessionStorage on every call.
let inflight: Promise<PriceTable | null> | null = null;

export async function getPriceTable(): Promise<PriceTable | null> {
  const cached = readCache();
  if (cached) return cached;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const res = await fetch(LITELLM_URL, { cache: "no-store" });
      if (!res.ok) return null;
      const json = (await res.json()) as Record<string, unknown>;
      if (!json || typeof json !== "object") return null;
      const table = parseLiteLLM(json);
      writeCache(table);
      return table;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// Look up a model in a table. Case-insensitive (the table keys are already
// lowercased). Returns null when no entry exists → caller shows no recommend.
export function lookupPrice(table: PriceTable | null, model: string): PriceRow | null {
  if (!table || !model) return null;
  return table.get(model.toLowerCase()) ?? null;
}

interface CPAMPPriceEntry {
  prompt?: unknown;
  completion?: unknown;
  cacheRead?: unknown;
  cache?: unknown;
  promptConfigured?: unknown;
  completionConfigured?: unknown;
  cacheReadConfigured?: unknown;
}

// Parse CPAMP's GET /v0/management/model-prices payload ({ prices: { [model]: { prompt, completion, cacheRead, cache } } }).
// CPAMP stores unit prices directly in USD per 1M tokens (same unit as KeyForm).
export function parseCPAMPPrices(raw: unknown): PriceTable {
  const table: PriceTable = new Map();
  if (!raw || typeof raw !== "object") return table;
  const root = raw as Record<string, unknown>;
  const map =
    root.prices && typeof root.prices === "object" && !Array.isArray(root.prices)
      ? (root.prices as Record<string, unknown>)
      : root;

  for (const [key, value] of Object.entries(map)) {
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const e = value as CPAMPPriceEntry;
    const input = num(e.prompt);
    const output = num(e.completion);
    // Prefer cacheRead when explicitly provided as a valid number; fall back to cache.
    const cacheRead =
      typeof e.cacheRead === "number" && Number.isFinite(e.cacheRead) && e.cacheRead >= 0
        ? e.cacheRead
        : num(e.cache);
    const configured =
      e.promptConfigured === true ||
      e.completionConfigured === true ||
      e.cacheReadConfigured === true;
    if (input === 0 && output === 0 && cacheRead === 0 && !configured) continue;

    table.set(key.toLowerCase(), {
      input_price_per_million: input,
      output_price_per_million: output,
      cache_read_price_per_million: cacheRead,
    });
  }
  return table;
}

// Look up a model in CPAMP's price table. Tries:
//   1. Exact target_model (case-insensitive)
//   2. Exact alias (when provided)
//   3. Stripped prefix after the last "/" on target_model (e.g. "cn/glm-5.3" -> "glm-5.3")
//   4. Stripped prefix after the last "/" on alias
export function lookupCPAMPPrice(
  table: PriceTable | null,
  targetModel: string,
  alias?: string,
): PriceRow | null {
  if (!table) return null;
  const candidates: string[] = [];
  const push = (s?: string) => {
    const v = (s ?? "").trim().toLowerCase();
    if (v && !candidates.includes(v)) candidates.push(v);
  };
  push(targetModel);
  push(alias);
  const stripPrefix = (s?: string) => {
    const v = (s ?? "").trim();
    const idx = v.lastIndexOf("/");
    return idx >= 0 && idx < v.length - 1 ? v.slice(idx + 1) : "";
  };
  push(stripPrefix(targetModel));
  push(stripPrefix(alias));

  for (const key of candidates) {
    const hit = table.get(key);
    if (hit) return hit;
  }
  return null;
}

// Fetch live model unit prices from CPAMP's /v0/management/model-prices endpoint.
// Uses direct fetch (without apiClient's 401/403 clearSession interceptor) so
// running against plain CPA (which lacks this CPAMP endpoint) never logs out
// the user. Falls back to window.location.origin when baseUrl points elsewhere.
export async function fetchCPAMPPrices(): Promise<PriceTable> {
  const s = getSession();
  if (!s || !s.baseUrl) {
    throw new Error("not authenticated");
  }
  const bases: string[] = [s.baseUrl.replace(/\/+$/, "")];
  try {
    if (typeof window !== "undefined" && window.location?.origin) {
      const origin = window.location.origin.replace(/\/+$/, "");
      if (origin && origin !== "null" && !bases.includes(origin)) {
        bases.push(origin);
      }
    }
  } catch {
    /* ignore */
  }

  let lastStatus = 0;
  let lastErr: unknown = null;
  for (const base of bases) {
    try {
      const res = await fetch(`${base}${CPAMP_PRICES_PATH}`, {
        cache: "no-store",
        headers: {
          Authorization: "Bearer " + s.secretKey,
        },
      });
      if (res.ok) {
        const json: unknown = await res.json();
        return parseCPAMPPrices(json);
      }
      lastStatus = res.status;
    } catch (err) {
      lastErr = err;
    }
  }

  if (lastStatus > 0) {
    throw new Error(`HTTP ${lastStatus}`);
  }
  throw lastErr instanceof Error ? lastErr : new Error("network error");
}

// Exposed for tests to reset cache state between cases.
export function _resetPriceCache(): void {
  try {
    sessionStorage.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
  inflight = null;
}