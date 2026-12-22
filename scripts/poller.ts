import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

import {
  AppConfig,
  ParsedEvent,
  PollerState,
} from '../src/types.js';
import { connectSpacetime, getReducerFunctions, type SpacetimeReducerClient } from '../src/spacetime-connection.js';
import { fetchAllHypersnapPages } from '../src/hypersnap.js';
import { isUpsert } from '../src/parse-hypersnap.js';
import {
  cursorFromState,
  loadConfig,
  parsePollerState,
  toStateFilePayload,
} from '../src/config.js';

export interface CliOptions {
  once: boolean;
  maxPages: number;
  pollTimeoutMs: number;
}

export interface Summary {
  applied: number;
  inserted: number;
  deleted: number;
  receivedFromApi: number;
  pageCount: number;
  cursor: bigint;
  error?: string;
}

function readFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1];
    }
  }
  return undefined;
}

export function parseArgs(
  args: string[] = process.argv.slice(2),
  defaults: { maxPages?: number; pollTimeoutMs?: number } = {}
): CliOptions {
  const once = args.includes('--once');
  const rawMaxPages = readFlagValue(args, '--max-pages');
  const rawTimeout = readFlagValue(args, '--timeout-ms');

  const parsePositive = (raw: string | undefined, fallback: number): number => {
    const trimmed = raw?.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) {
      return fallback;
    }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  };

  return {
    once,
    maxPages: parsePositive(rawMaxPages, defaults.maxPages ?? 4),
    pollTimeoutMs: parsePositive(rawTimeout, defaults.pollTimeoutMs ?? 12_000),
  };
}

async function readState(statePath: string): Promise<PollerState> {
  const absolute = path.resolve(process.cwd(), statePath);
  const raw = await readFile(absolute, 'utf8').catch(() => null);
  return parsePollerState(raw);
}

async function writeState(statePath: string, state: PollerState): Promise<void> {
  const absolute = path.resolve(process.cwd(), statePath);
  await writeFile(absolute, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function parseDeleteEventMillis(event: Extract<ParsedEvent, { kind: 'delete' }>): bigint {
  return BigInt(Math.max(0, event.eventTimestampSeconds)) * 1000n;
}

function buildReducePayloads(event: ParsedEvent) {
  if (isUpsert(event)) {
    const createdAtMillis = BigInt(Math.max(0, event.createdAtSeconds)) * 1000n;
    const eventId = BigInt(event.eventId);
    const blockNumber = event.blockNumber === null ? null : BigInt(event.blockNumber);

    return {
      upsert: {
        hash: event.hash,
        fid: event.fid,
        text: event.text,
        createdAtMillis,
        eventTimestampMillis: createdAtMillis,
        eventId,
        sourceType: event.sourceType,
        sourceEventId: event.eventId,
        blockNumber,
        parentFid: event.parentFid,
        parentHash: event.parentHash,
        mentionsJson: JSON.stringify(event.mentions),
      } as const,
      delete: null,
    };
  }

  const deleteEvent = event;
  return {
    upsert: null,
    delete: {
      hash: deleteEvent.hash,
      eventId: BigInt(deleteEvent.eventId),
      sourceType: deleteEvent.sourceType,
      sourceEventId: deleteEvent.eventId,
      blockNumber: deleteEvent.blockNumber === null ? null : BigInt(deleteEvent.blockNumber),
      eventTimestampMillis: parseDeleteEventMillis(deleteEvent),
    } as const,
  };
}

function logSummary(message: string, summary: Summary): void {
  const status = {
    ...summary,
    cursor: summary.cursor.toString(),
  };

  if (summary.error) {
    console.error(`[poller] ${message}`, status);
    return;
  }

  console.log(`[poller] ${message}`, status);
}

function withDefaultCursor(stateCursorFrom: bigint, reducerActionsCount: number, parsedCursor: bigint): bigint {
  return reducerActionsCount === 0 ? stateCursorFrom : parsedCursor;
}

export async function pollOnce(
  config: AppConfig,
  reducers: SpacetimeReducerClient,
  maxPages: number,
  pollTimeoutMs: number
): Promise<Summary> {
  const state = await readState(config.poller.statePath);
  const stateCursor = cursorFromState(state);

  const result = await fetchAllHypersnapPages(
    {
      baseUrl: config.poller.hypersnapHttpUrl,
      pageSize: config.poller.hypersnapPageSize,
      timeoutMs: Math.max(1, pollTimeoutMs),
    },
    stateCursor,
    maxPages
  );

  const reducerActions = result.events.map(buildReducePayloads);
  const nextFromEventId = withDefaultCursor(stateCursor.fromEventId, reducerActions.length, result.cursor.fromEventId);
  const summary: Summary = {
    applied: 0,
    inserted: 0,
    deleted: 0,
    receivedFromApi: result.receivedCount,
    pageCount: reducerActions.length,
    cursor: nextFromEventId,
  };

  for (const action of reducerActions) {
    if (action.upsert) {
      await reducers.upsertCast(action.upsert);
      summary.applied += 1;
      summary.inserted += 1;
      continue;
    }

    await reducers.deleteCast(action.delete!);
    summary.applied += 1;
    summary.deleted += 1;
  }

  const nextCursorState = toStateFilePayload({
    fromEventId: nextFromEventId,
    pageToken: reducerActions.length > 0 ? result.cursor.pageToken : null,
  });

  await reducers.updateCursor({
    fromEventId: nextFromEventId,
    pageToken: nextCursorState.pageToken,
    pollerName: config.poller.pollerName,
  });
  await writeState(config.poller.statePath, nextCursorState);

  return summary;
}

function createFailureSummary(error: unknown): Summary {
  return {
    applied: 0,
    inserted: 0,
    deleted: 0,
    receivedFromApi: 0,
    pageCount: 0,
    cursor: 0n,
    error: error instanceof Error ? error.message : 'unknown error',
  };
}

async function waitForSpacetimeConnection(config: AppConfig['spacetime']) {
  return await new Promise<ReturnType<typeof connectSpacetime>['conn']>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('SpacetimeDB connect timeout'));
    }, 15_000);

    const onDone = () => {
      clearTimeout(timeout);
    };

    connectSpacetime(
      config,
      ({ conn, identityHex }) => {
        onDone();
        console.log(`SpacetimeDB connected: ${identityHex.slice(0, 16)}...`);
        resolve(conn);
      },
      (_ctx, error) => {
        onDone();
        reject(error);
      },
      () => {
        console.log('SpacetimeDB disconnected.');
      }
    );
  });
}

export function createCycleRunner(
  executePoll: () => Promise<Summary>,
  onLog: (message: string, summary: Summary) => void = logSummary
): (label: string) => Promise<boolean> {
  let inFlight = false;

  return async (label: string): Promise<boolean> => {
    if (inFlight) {
      return true;
    }

    inFlight = true;
    try {
      const summary = await executePoll();
      onLog(label, summary);
      return !summary.error;
    } catch (error) {
      onLog(label, createFailureSummary(error));
      return false;
    } finally {
      inFlight = false;
    }
  };
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) {
    return false;
  }

  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2), {
    maxPages: config.poller.maxPagesPerPoll,
    pollTimeoutMs: config.poller.hypersnapTimeoutMs,
  });

  const conn = await waitForSpacetimeConnection(config.spacetime);
  const reducers = getReducerFunctions(conn);

  const runCycle = createCycleRunner(() =>
    pollOnce(config, reducers, args.maxPages, args.pollTimeoutMs)
  );

  const succeeded = await runCycle(args.once ? 'once completed' : 'poll cycle completed');

  if (args.once) {
    conn.disconnect();
    if (!succeeded) {
      process.exitCode = 1;
    }
    return;
  }

  const timer = setInterval(() => {
    void runCycle('poll cycle completed');
  }, config.poller.hypersnapPollIntervalMs);

  const shutdown = () => {
    clearInterval(timer);
    conn.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // keep process alive
  await new Promise<void>(() => undefined);
}

if (isExecutedDirectly()) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
