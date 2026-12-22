import { PollerRuntimeConfig, AppConfig, SpaceTimeConfig, PollerState, PollCursor } from './types.js';

const DEFAULT_HYPERCAST_STATE_FILE = '.hypercast-state.json';

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseAllowedHosts(value: string | undefined): string[] {
  if (!value) return ['localhost', '127.0.0.1', '::1'];
  return value
    .split(',')
    .map(host => stripIpv6Brackets(host.trim().toLowerCase()))
    .filter(host => host.length > 0);
}

function normalizeHosts(url: URL): string {
  return stripIpv6Brackets(url.hostname.toLowerCase());
}

function validateHypersnapUrl(rawUrl: string, allowUntrusted: boolean, allowedHosts: string[]): string {
  const parsed = new URL(rawUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Hypersnap endpoint must use http or https. Received: ${parsed.protocol}`);
  }

  const host = normalizeHosts(parsed);
  if (!allowUntrusted && !allowedHosts.includes(host) && !allowedHosts.includes('*')) {
    throw new Error(
      `Hypersnap endpoint host '${host}' is not in allowlist. Set HYPERSNAP_ALLOW_UNTRUSTED=true or update HYPERSNAP_ALLOWED_HOSTS.`
    );
  }

  return parsed.origin;
}

function normalizeNonNegativeBigIntString(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return String(raw);
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    return BigInt(trimmed).toString();
  }

  return null;
}

function normalizePageToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parsePollerState(raw?: string | null): PollerState {
  if (!raw) {
    return {
      fromEventId: '0',
      pageToken: null,
    };
  }

  try {
    const parsed = JSON.parse(raw);
    const fromEventId = normalizeNonNegativeBigIntString(parsed?.fromEventId);
    if (fromEventId !== null) {
      return {
        fromEventId,
        pageToken: normalizePageToken(parsed?.pageToken),
      };
    }
  } catch {
    // malformed state should not block polling; fall back to defaults
  }

  return {
    fromEventId: '0',
    pageToken: null,
  };
}

export function cursorFromState(state: PollerState): PollCursor {
  const fromEventId = normalizeNonNegativeBigIntString(state.fromEventId);
  return {
    fromEventId: fromEventId !== null ? BigInt(fromEventId) : 0n,
    pageToken: normalizePageToken(state.pageToken),
  };
}

export function toStateFilePayload(cursor: PollCursor): PollerState {
  return {
    fromEventId: cursor.fromEventId.toString(),
    pageToken: cursor.pageToken,
  };
}

export function loadConfig(): AppConfig {
  const allowUntrusted = parseBoolEnv(process.env.HYPERSNAP_ALLOW_UNTRUSTED, false);
  const allowedHosts = parseAllowedHosts(process.env.HYPERSNAP_ALLOWED_HOSTS);
  const hypersnapHttpUrl = validateHypersnapUrl(
    process.env.HYPERSNAP_HTTP_URL ?? 'http://127.0.0.1:3381',
    allowUntrusted,
    allowedHosts
  );

  const poller: PollerRuntimeConfig = {
    hypersnapHttpUrl,
    hypersnapPollIntervalMs: parseIntEnv(process.env.HYPERSNAP_POLL_INTERVAL_MS, 30 * 60 * 1000),
    hypersnapTimeoutMs: parseIntEnv(process.env.HYPERSNAP_REQUEST_TIMEOUT_MS, 12_000),
    maxPagesPerPoll: parseIntEnv(process.env.HYPERSNAP_MAX_PAGES_PER_POLL, 4),
    hypersnapPageSize: parseIntEnv(process.env.HYPERSNAP_PAGE_SIZE, 100),
    eventLookbackMode: parseBoolEnv(process.env.HYPERSNAP_EVENT_LOOKBACK, false),
    pollerName: process.env.HYPERCAST_POLLER_NAME ?? 'local-poller',
    statePath: process.env.HYPERSNAP_STATE_PATH ?? DEFAULT_HYPERCAST_STATE_FILE,
    allowUntrustedEndpoint: allowUntrusted,
    allowedHypersnapHosts: allowedHosts,
  };

  const spacetime: SpaceTimeConfig = {
    uri: process.env.SPACETIMEDB_URI ?? 'ws://localhost:3000',
    databaseName: process.env.SPACETIMEDB_DB_NAME ?? 'hypercast',
  };

  return {
    poller,
    spacetime,
    ui: {
      initialLimit: parseIntEnv(process.env.HYPERCAST_UI_INITIAL_LIMIT, 100),
    },
  };
}
