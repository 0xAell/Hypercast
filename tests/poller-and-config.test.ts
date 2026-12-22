import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLIENT_STORAGE_KEYS, loadClientConfig } from '../src/client-config.js';
import { cursorFromState, loadConfig, parsePollerState } from '../src/config.js';
import { safeBigInt } from '../src/main.js';
import { createCycleRunner, parseArgs, pollOnce } from '../scripts/poller.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('poller CLI args, cycle runner, and timeout passthrough', () => {
  it('uses config defaults for maxPages and pollTimeoutMs unless overridden by CLI flags', () => {
    expect(parseArgs([], { maxPages: 9, pollTimeoutMs: 25_000 })).toEqual({
      once: false,
      maxPages: 9,
      pollTimeoutMs: 25_000,
    });

    expect(
      parseArgs(['--once', '--max-pages=3', '--timeout-ms=60000'], {
        maxPages: 9,
        pollTimeoutMs: 25_000,
      })
    ).toEqual({
      once: true,
      maxPages: 3,
      pollTimeoutMs: 60_000,
    });

    expect(
      parseArgs(['--max-pages', '2', '--timeout-ms', '3000'], {
        maxPages: 9,
        pollTimeoutMs: 25_000,
      })
    ).toEqual({
      once: false,
      maxPages: 2,
      pollTimeoutMs: 3_000,
    });

    expect(
      parseArgs(['--max-pages=2abc', '--timeout-ms=-5'], {
        maxPages: 7,
        pollTimeoutMs: 18_000,
      })
    ).toEqual({
      once: false,
      maxPages: 7,
      pollTimeoutMs: 18_000,
    });
  });

  it('honors pollTimeoutMs outside [5000, 30000] instead of clamping', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'hypercast-test-'));
    try {
      vi.spyOn(globalThis, 'setTimeout');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ events: [] }), { status: 200 }))
      );

      process.env.HYPERSNAP_STATE_PATH = path.join(dir, 'state.json');
      const config = loadConfig();
      const reducers = {
        upsertCast: vi.fn(async () => undefined),
        deleteCast: vi.fn(async () => undefined),
        updateCursor: vi.fn(async () => undefined),
      };

      await pollOnce(config, reducers, 1, 60_000);
      expect(globalThis.setTimeout).toHaveBeenCalledWith(expect.any(Function), 60_000);

      await pollOnce(config, reducers, 1, 3_000);
      expect(globalThis.setTimeout).toHaveBeenCalledWith(expect.any(Function), 3_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prevents overlapping concurrent poll cycles and reports failures for --once exit handling', async () => {
    let active = 0;
    let maxConcurrent = 0;
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const runCycle = createCycleRunner(
      async () => {
        calls += 1;
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        try {
          if (calls === 1) {
            await firstGate;
          }
          if (calls === 2) {
            throw new Error('upstream 503');
          }
          return {
            applied: 1,
            inserted: 1,
            deleted: 0,
            receivedFromApi: 1,
            pageCount: 1,
            cursor: 10n,
          };
        } finally {
          active -= 1;
        }
      },
      () => undefined
    );

    const p1 = runCycle('cycle-1');
    const pOverlap = runCycle('cycle-overlap');
    expect(await pOverlap).toBe(true);
    expect(calls).toBe(1);

    releaseFirst();
    expect(await p1).toBe(true);
    expect(maxConcurrent).toBe(1);

    expect(await runCycle('cycle-fail')).toBe(false);
    expect(calls).toBe(2);
  });
});

describe('poller state and server config validation', () => {
  it('rejects negative or non-decimal cursors and normalizes blank page tokens', () => {
    expect(parsePollerState('{"fromEventId":"-5","pageToken":"tok"}')).toEqual({
      fromEventId: '0',
      pageToken: null,
    });
    expect(cursorFromState({ fromEventId: '-99', pageToken: '   ' })).toEqual({
      fromEventId: 0n,
      pageToken: null,
    });
    expect(parsePollerState('{"fromEventId":42,"pageToken":"   "}')).toEqual({
      fromEventId: '42',
      pageToken: null,
    });
  });

  it('matches IPv6 loopback hosts with or without brackets in HYPERSNAP_ALLOWED_HOSTS', () => {
    process.env.HYPERSNAP_HTTP_URL = 'http://[::1]:3381';
    process.env.HYPERSNAP_ALLOWED_HOSTS = 'localhost, 127.0.0.1, ::1';
    process.env.HYPERSNAP_ALLOW_UNTRUSTED = ' false ';
    const config = loadConfig();
    expect(config.poller.hypersnapHttpUrl).toBe('http://[::1]:3381');
    expect(config.poller.allowUntrustedEndpoint).toBe(false);
  });
});

describe('client config and 64-bit safeBigInt', () => {
  it('preserves 64-bit string precision above Number.MAX_SAFE_INTEGER and clamps negative bigints', () => {
    expect(safeBigInt('9007199254740993')).toBe(9007199254740993n);
    expect(safeBigInt('0x100')).toBe(256n);
    expect(safeBigInt(-12n, 0n)).toBe(0n);
    expect(safeBigInt('123abc', 7n)).toBe(7n);
  });

  it('sanitizes invalid stored mode/URI values and falls back to storage when query params are invalid', () => {
    const store = new Map<string, string>([
      [CLIENT_STORAGE_KEYS.mode, 'corrupted-mode'],
      [CLIENT_STORAGE_KEYS.uiLimit, '45'],
      [CLIENT_STORAGE_KEYS.hypersnapTimeoutMs, '22000'],
      [CLIENT_STORAGE_KEYS.hypersnapReverse, 'true'],
      [CLIENT_STORAGE_KEYS.spacetimeEnabled, 'invalid-bool'],
      [CLIENT_STORAGE_KEYS.spacetimeUri, 'javascript:alert(1)'],
      [CLIENT_STORAGE_KEYS.spacetimeDb, '   '],
    ]);

    vi.stubGlobal('window', {
      location: {
        search: '?uiLimit=99999&hypersnapTimeoutMs=bad&hypersnap=&hypersnapBaseUrl=http://127.0.0.1:4444&hypersnapReverse=invalid',
      },
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
      },
    });

    const config = loadClientConfig();
    expect(config.ui.fallbackMode).toBe('hypersnap');
    expect(config.ui.initialLimit).toBe(45);
    expect(config.hypersnap.timeoutMs).toBe(22_000);
    expect(config.hypersnap.baseUrl).toBe('http://127.0.0.1:4444');
    expect(config.hypersnap.reverse).toBe(true);
    expect(config.spacetime.enabled).toBe(true);
    expect(config.spacetime.uri).toBe('ws://localhost:3000');
    expect(config.spacetime.databaseName).toBe('hypercast');
  });
});
