import { afterEach, describe, expect, it, vi } from 'vitest';
import { HypersnapCastFeed } from '../src/hypersnap-feed.js';
import { reducers } from '../src/module_bindings/index.js';

const add = (id: string) => ({
  type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
  id,
  mergeMessageBody: {
    message: {
      hash: '0xf' + id,
      data: { type: 'MESSAGE_TYPE_CAST_ADD', timestamp: 111, fid: 12, castAddBody: { text: id } },
    },
  },
});
function input(maxPages: number, ...pages: unknown[]) {
  const urls: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(new URL(url).searchParams);
    if (!pages.length) throw Error('exceeded budget');
    return Response.json(pages.shift());
  });
  const feed = new HypersnapCastFeed({
    baseUrl: 'https://feed.invalid',
    timeoutMs: 1000,
    reverse: true,
    maxPages,
    pageSize: 8,
  });
  return { feed, urls };
}
afterEach(() => vi.unstubAllGlobals());
describe('page replay', () => {
  it('advances on a terminal page using the next event after the newest ID', async () => {
    const { feed, urls } = input(1, { events: [add('9007199254740993')] }, { events: [] });
    const first = await feed.refresh();
    expect(first.lastCursor).toEqual({ fromEventId: 9007199254740994n, pageToken: null });
    await feed.refresh();
    expect(urls[1].get('from_event_id')).toBe('9007199254740994');
  });
  it('follows page tokens across older pages and filtered messages with a fixed refresh budget', async () => {
    const { feed, urls } = input(
      2,
      { events: [add('11')], nextPageToken: 'A' },
      { events: [{ type: 'OTHER' }], nextPageToken: 'B' },
      { events: [add('7')], nextPageToken: 'C' },
      { events: [add('4')] }
    );
    expect((await feed.refresh()).lastCursor).toEqual({ fromEventId: 12n, pageToken: 'B' });
    expect((await feed.refresh()).lastCursor).toEqual({ fromEventId: 12n, pageToken: null });
    expect(urls.map(u => u.get('pageToken'))).toEqual([null, 'A', 'B', 'C']);
    expect(feed.rows.map(r => r.eventId)).toEqual([11n, 7n, 4n]);
  });
  it('stops on a repeated token instead of pinning future refreshes to a loop', async () => {
    const { feed, urls } = input(
      7,
      { events: [add('5')], nextPageToken: 'A' },
      { events: [add('6')], nextPageToken: 'A' }
    );
    expect((await feed.refresh()).lastCursor).toEqual({ fromEventId: 7n, pageToken: null });
    expect(urls.length).toBe(2);
  });
  it('maps the client accessors to the wire names used by the compiled module', () => {
    expect([reducers.upsertCast.name, reducers.deleteCast.name, reducers.updateCursor.name]).toEqual([
      'upsert_cast',
      'delete_cast',
      'update_cursor',
    ]);
  });
});
