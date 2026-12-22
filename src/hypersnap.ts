import type { PollCursor, ParsedEventsPage } from './types.js';
import { buildHypersnapEventsUrl, parseEventsResponse } from './parse-hypersnap.js';

interface FetchHypersnapConfig {
  baseUrl: string;
  pageSize: number;
  timeoutMs: number;
  reverse?: boolean;
}

export async function fetchHypersnapPage(
  config: FetchHypersnapConfig,
  cursor: PollCursor
): Promise<ParsedEventsPage> {
  const url = buildHypersnapEventsUrl(
    config.baseUrl,
    cursor,
    config.pageSize,
    config.reverse ?? false
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Hypersnap request failed (${response.status} ${response.statusText}) ${text.slice(0, 400)}`);
    }

    const body = await response.text();
    return parseEventsResponse(body);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAllHypersnapPages(
  config: FetchHypersnapConfig,
  startCursor: PollCursor,
  maxPages: number
): Promise<ParsedEventsPage> {
  let cursor = startCursor;
  const aggregate: ParsedEventsPage = {
    events: [],
    hasMore: false,
    pageToken: null,
    cursor,
    receivedCount: 0,
  };

  const tokens = new Set<string>();
  if (cursor.pageToken) tokens.add(cursor.pageToken);
  for (let page = 0; page < maxPages; page += 1) {
    const pageResult = await fetchHypersnapPage(config, cursor);
    aggregate.events.push(...pageResult.events);
    aggregate.receivedCount += pageResult.receivedCount;
    // Tokens describe traversal, including reverse pages. The numeric watermark
    // describes the next refresh after traversal and must never move backwards.
    const fromEventId = pageResult.cursor.fromEventId > cursor.fromEventId
      ? pageResult.cursor.fromEventId
      : cursor.fromEventId;
    const next = pageResult.pageToken;
    const pageToken = next && !tokens.has(next) ? next : null;
    cursor = { fromEventId, pageToken };
    aggregate.cursor = cursor;
    aggregate.pageToken = pageToken;
    aggregate.hasMore = pageToken !== null;
    if (!pageToken) break;
    tokens.add(pageToken);
  }

  return aggregate;
}
