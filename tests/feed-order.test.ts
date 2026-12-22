import { afterEach, describe, expect, it, vi } from 'vitest';
import { HypersnapCastFeed } from '../src/hypersnap-feed.js';

const hash = '0xace';
const big = 9007199254740992n;
function up(id: bigint, key = hash) {
  return {
    type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
    id: String(id),
    mergeMessageBody: {
      message: {
        hash: key,
        data: {
          type: 'MESSAGE_TYPE_CAST_ADD',
          fid: 1,
          timestamp: 1711000000,
          castAddBody: { text: 'rev ' + id },
        },
      },
    },
  };
}
function del(id: bigint, key = hash) {
  return {
    type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
    id: String(id),
    mergeMessageBody: {
      message: {
        hash: '0xf00',
        data: { type: 'MESSAGE_TYPE_CAST_REMOVE', castRemoveBody: { targetHash: key } },
      },
    },
  };
}
function fixture(...pages: unknown[][]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (!pages.length) throw Error('Extra fetch');
      return new Response(JSON.stringify({ events: pages.shift() }), { status: 200 });
    })
  );
  return new HypersnapCastFeed({
    baseUrl: 'https://feed.invalid',
    pageSize: 50,
    maxPages: 1,
    timeoutMs: 1000,
  });
}
afterEach(() => vi.unstubAllGlobals());
describe('replaying out-of-order cast pages', () => {
  it('keeps an unseen remove across refreshes, rejects the stale add and accepts a later version', async () => {
    const feed = fixture([del(big + 1n)], [up(big)], [up(big + 2n)]);
    expect((await feed.refresh()).removed).toBe(0);
    expect(await feed.refresh()).toMatchObject({ added: 0, updated: 0, removed: 0, totalVisible: 0 });
    expect(feed.rows).toEqual([]);
    await feed.refresh();
    expect(feed.rows.map(r => r.eventId)).toEqual([big + 2n]);
  });
  it('ignores an older remove and duplicate adds', async () => {
    const feed = fixture([up(7n)], [del(5n), up(7n)]);
    await feed.refresh();
    expect(await feed.refresh()).toMatchObject({ added: 0, updated: 0, removed: 0, totalVisible: 1 });
  });
  it('never restores a deletion from the same event or a displaced add in deletedMessages', async () => {
    const removed = {
      ...del(5n),
      mergeMessageBody: { ...del(5n).mergeMessageBody, deletedMessages: [up(1n).mergeMessageBody.message] },
    };
    const feed = fixture([up(1n), removed], [up(5n)]);
    expect(await feed.refresh()).toMatchObject({ added: 1, updated: 0, removed: 1, totalVisible: 0 });
    expect(await feed.refresh()).toMatchObject({ added: 0, updated: 0, removed: 0, totalVisible: 0 });
  });
  it('updates the high-water mark on a second remove and clears it on explicit reset', async () => {
    const feed = fixture([up(1n), del(2n)], [del(6n), up(4n)], [up(4n)]);
    await feed.refresh();
    expect(await feed.refresh()).toMatchObject({ added: 0, updated: 0, removed: 0, totalVisible: 0 });
    feed.reset();
    expect((await feed.refresh()).added).toBe(1);
  });
  it('treats a displaced add as a tombstone, even when a different cast won the merge', async () => {
    const winner = up(6n, '0xbc');
    const displaced = up(4n).mergeMessageBody.message;
    const merged = {
      ...winner,
      mergeMessageBody: { ...winner.mergeMessageBody, deletedMessages: [displaced] },
    };
    const feed = fixture([merged], [up(4n)]);
    expect(await feed.refresh()).toMatchObject({ added: 1, totalVisible: 1 });
    expect(await feed.refresh()).toMatchObject({ added: 0, updated: 0, totalVisible: 1 });
    expect(feed.rows.map(r => r.hash)).toEqual(['0xbc']);
  });
});
