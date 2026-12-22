export interface ClientSpacetimeConfig {
  uri: string;
  databaseName: string;
  enabled: boolean;
}

export interface ClientHypersnapConfig {
  baseUrl: string;
  timeoutMs: number;
  pageSize: number;
  pollIntervalMs: number;
  maxPagesPerPoll: number;
  reverse: boolean;
  allowUntrustedHost: boolean;
  hostIsTrusted: boolean;
}

export interface ClientUiConfig {
  initialLimit: number;
  fallbackMode: 'hypersnap' | 'spacetime';
}

export interface ClientConfig {
  spacetime: ClientSpacetimeConfig;
  hypersnap: ClientHypersnapConfig;
  ui: ClientUiConfig;
}

export const CLIENT_STORAGE_KEYS = {
  hypersnapUrl: 'hypercast.hypersnapUrl',
  hypersnapTimeoutMs: 'hypercast.hypersnapTimeoutMs',
  hypersnapPageSize: 'hypercast.hypersnapPageSize',
  hypersnapPollIntervalMs: 'hypercast.hypersnapPollIntervalMs',
  hypersnapMaxPages: 'hypercast.hypersnapMaxPages',
  hypersnapReverse: 'hypercast.hypersnapReverse',
  allowUntrustedHost: 'hypercast.allowUntrustedHost',
  uiLimit: 'hypercast.uiLimit',
  mode: 'hypercast.mode',
  spacetimeUri: 'hypercast.spacetimeUri',
  spacetimeDb: 'hypercast.spacetimeDb',
  spacetimeEnabled: 'hypercast.spacetimeEnabled',
} as const;

const DEFAULT_HYPERSNAP_BASE_URL = 'http://127.0.0.1:3381';
const DEFAULT_HYPERSNAP_TIMEOUT_MS = 15_000;
const DEFAULT_HYPERSNAP_PAGE_SIZE = 100;
const DEFAULT_HYPERSNAP_POLL_MS = 30_000;
const DEFAULT_HYPERSNAP_MAX_PAGES = 2;
const DEFAULT_UI_LIMIT = 200;

const TRUSTED_LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
]);

function tryParseBoolean(value: string | null): boolean | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }

  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return null;
}

function resolveBoolean(candidates: Array<string | null>, fallback = false): boolean {
  for (const candidate of candidates) {
    const parsed = tryParseBoolean(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }

  return fallback;
}

function tryParseInteger(value: string | null, min = 1, max = 2_000_000): number | null {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return null;
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }

  return parsed;
}

function resolveInteger(
  candidates: Array<string | null>,
  fallback: number,
  min = 1,
  max = 2_000_000
): number {
  for (const candidate of candidates) {
    const parsed = tryParseInteger(candidate, min, max);
    if (parsed !== null) {
      return parsed;
    }
  }

  return fallback;
}

function safeParseUrl(raw: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return null;
    }

    return url.origin;
  } catch {
    return null;
  }
}

function safeParseSpacetimeUri(raw: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) {
      return null;
    }

    return trimmed;
  } catch {
    return null;
  }
}

function parseMode(raw: string | null): 'hypersnap' | 'spacetime' | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'spacetime' || normalized === 'hypersnap') {
    return normalized;
  }

  return null;
}

function getQueryParam(key: string): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  const query = new URLSearchParams(window.location.search);
  return query.get(key);
}

function readStoredValue(key: string): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function isTrustedHypersnapHost(url: URL): boolean {
  return TRUSTED_LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.farcaster.xyz');
}

export function loadClientConfig(): ClientConfig {
  const endpointFromQuery =
    safeParseUrl(getQueryParam('hypersnap')) ?? safeParseUrl(getQueryParam('hypersnapBaseUrl'));
  const endpointFromStorage = safeParseUrl(readStoredValue(CLIENT_STORAGE_KEYS.hypersnapUrl));
  const baseUrl = endpointFromQuery ?? endpointFromStorage ?? DEFAULT_HYPERSNAP_BASE_URL;
  const parsedBaseUrl = new URL(baseUrl);

  const allowUntrustedHost = resolveBoolean(
    [
      getQueryParam('hypersnapAllowUntrustedHost'),
      getQueryParam('allowUntrustedHost'),
      getQueryParam('allow_untrusted'),
      readStoredValue(CLIENT_STORAGE_KEYS.allowUntrustedHost),
    ],
    false
  );

  const hypersnap = {
    baseUrl,
    timeoutMs: resolveInteger(
      [getQueryParam('hypersnapTimeoutMs'), readStoredValue(CLIENT_STORAGE_KEYS.hypersnapTimeoutMs)],
      DEFAULT_HYPERSNAP_TIMEOUT_MS,
      1_000,
      120_000
    ),
    pageSize: resolveInteger(
      [getQueryParam('hypersnapPageSize'), readStoredValue(CLIENT_STORAGE_KEYS.hypersnapPageSize)],
      DEFAULT_HYPERSNAP_PAGE_SIZE,
      10,
      500
    ),
    pollIntervalMs: resolveInteger(
      [
        getQueryParam('hypersnapPollIntervalMs'),
        readStoredValue(CLIENT_STORAGE_KEYS.hypersnapPollIntervalMs),
      ],
      DEFAULT_HYPERSNAP_POLL_MS,
      5_000,
      120_000
    ),
    maxPagesPerPoll: resolveInteger(
      [getQueryParam('hypersnapMaxPages'), readStoredValue(CLIENT_STORAGE_KEYS.hypersnapMaxPages)],
      DEFAULT_HYPERSNAP_MAX_PAGES,
      1,
      50
    ),
    reverse: resolveBoolean(
      [getQueryParam('hypersnapReverse'), readStoredValue(CLIENT_STORAGE_KEYS.hypersnapReverse)],
      true
    ),
    allowUntrustedHost,
    hostIsTrusted: allowUntrustedHost || isTrustedHypersnapHost(parsedBaseUrl),
  } as const;

  const uiLimit = resolveInteger(
    [getQueryParam('uiLimit'), readStoredValue(CLIENT_STORAGE_KEYS.uiLimit)],
    DEFAULT_UI_LIMIT,
    5,
    500
  );

  const spacetimeEnabled = resolveBoolean(
    [getQueryParam('spacetimeEnabled'), readStoredValue(CLIENT_STORAGE_KEYS.spacetimeEnabled)],
    true
  );

  const spacetimeUri =
    safeParseSpacetimeUri(getQueryParam('spacetimedbUri')) ??
    safeParseSpacetimeUri(readStoredValue(CLIENT_STORAGE_KEYS.spacetimeUri)) ??
    'ws://localhost:3000';

  const spacetimeDb =
    getQueryParam('spacetimedbDb')?.trim() ||
    readStoredValue(CLIENT_STORAGE_KEYS.spacetimeDb)?.trim() ||
    'hypercast';

  return {
    hypersnap,
    spacetime: {
      uri: spacetimeUri,
      databaseName: spacetimeDb,
      enabled: spacetimeEnabled,
    },
    ui: {
      initialLimit: uiLimit,
      fallbackMode:
        parseMode(getQueryParam('mode')) ??
        parseMode(readStoredValue(CLIENT_STORAGE_KEYS.mode)) ??
        'hypersnap',
    },
  };
}
