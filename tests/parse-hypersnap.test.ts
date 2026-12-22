import { afterEach, describe, expect, it } from 'vitest';

import {
  FARCASTER_EPOCH_UNIX_SECONDS,
  buildHypersnapEventsUrl,
  parseEventsResponse,
  isUpsert,
} from '../src/parse-hypersnap.js';
import { cursorFromState, parsePollerState } from '../src/config.js';

const originalBuffer = globalThis.Buffer;

afterEach(() => {
  globalThis.Buffer = originalBuffer;
});

describe('buildHypersnapEventsUrl', () => {
  it('builds page token and event cursor query params', () => {
    const base = buildHypersnapEventsUrl('http://127.0.0.1:3381', {
      fromEventId: 123n,
      pageToken: null,
    }, 77);

    expect(base).toContain('from_event_id=123');
    expect(base).toContain('pageSize=77');

    const withToken = buildHypersnapEventsUrl('http://127.0.0.1:3381', {
      fromEventId: 123n,
      pageToken: 'abc',
    }, 77);

    expect(withToken).toContain('pageToken=abc');
    expect(withToken).not.toContain('from_event_id');

    const reverse = buildHypersnapEventsUrl('http://127.0.0.1:3381', {
      fromEventId: 123n,
      pageToken: null,
    }, 50, true);

    expect(reverse).toContain('reverse=true');
    expect(base.includes('reverse')).toBe(false);
  });
});

describe('parseEventsResponse', () => {
  it('parses cast add and remove actions', () => {
    const body = {
      events: [
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 10,
          mergeMessageBody: {
            message: {
              hash: '0xdeadbeef',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 123,
                timestamp: 1700000000,
                castAddBody: {
                  text: 'hello world',
                  mentions: [2, 3],
                  parentCastId: {
                    fid: 11,
                    hash: '0x11aa',
                  },
                },
              },
            },
            deletedMessages: [
              {
                data: {
                  type: 'MESSAGE_TYPE_CAST_REMOVE',
                  castRemoveBody: {
                    targetHash: '0xabc',
                  },
                },
                hash: '0xignored',
              },
            ],
          },
        },
      ],
      nextPageToken: 'tok',
    };

    const parsed = parseEventsResponse(JSON.stringify(body));
    expect(parsed.events).toHaveLength(2);
    expect(isUpsert(parsed.events[0])).toBe(true);
    expect(parsed.events[0]).toMatchObject({
      kind: 'upsert',
      hash: '0xdeadbeef',
      fid: 123,
      sourceType: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
    });

    expect(parsed.events[1]).toMatchObject({
      kind: 'delete',
      hash: '0xabc',
      sourceType: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
    });
    expect(parsed.cursor.fromEventId).toBe(11n);
    expect(parsed.pageToken).toBe('tok');
    expect(parsed.hasMore).toBe(true);
  });

  it('decodes base64 and base64url hashes without Node Buffer and rejects malformed hashes', () => {
    // Simulate browser runtime where globalThis.Buffer is undefined
    // @ts-expect-error simulating browser environment without Node Buffer
    globalThis.Buffer = undefined;

    const body = {
      events: [
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 21,
          mergeMessageBody: {
            message: {
              // 20-byte hash 0xabab...ab in standard padded base64
              hash: 'q6urq6urq6urq6urq6urq6urq6s=',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 42,
                timestamp: 89_231_200,
                castAddBody: {
                  text: 'from protobuf json',
                  // 0xdeadbeef in base64url
                  parentCastId: {
                    fid: 7,
                    hash: '3q2-7w',
                  },
                },
              },
            },
            deletedMessages: [
              {
                hash: '0xignored',
                data: {
                  type: 'MESSAGE_TYPE_CAST_REMOVE',
                  timestamp: 89_231_250,
                  castRemoveBody: {
                    // 0xdeadbeef in standard base64
                    targetHash: '3q2+7w==',
                  },
                },
              },
            ],
          },
        },
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 22,
          mergeMessageBody: {
            message: {
              hash: '0XCAFEBABE',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 43,
                timestamp: 100,
                castAddBody: { text: 'uppercase 0X prefix' },
              },
            },
          },
        },
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 23,
          mergeMessageBody: {
            message: {
              hash: '0xignored',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 44,
                timestamp: 100,
                castAddBody: { text: 'bad 0x hash must not decode as base64' },
              },
            },
          },
        },
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 24,
          mergeMessageBody: {
            message: {
              hash: 'invalid',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 45,
                timestamp: 100,
                castAddBody: { text: 'non-padded non-hex word must be rejected' },
              },
            },
          },
        },
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 25,
          mergeMessageBody: {
            message: {
              hash: 'ab==',
              data: {
                type: 'MESSAGE_TYPE_CAST_ADD',
                fid: 46,
                timestamp: 100,
                castAddBody: { text: 'non-canonical base64 padding bits must be rejected' },
              },
            },
          },
        },
      ],
    };

    const parsed = parseEventsResponse(JSON.stringify(body));
    expect(parsed.events).toHaveLength(3);
    expect(parsed.events[0]).toMatchObject({
      kind: 'upsert',
      hash: '0xabababababababababababababababababababab',
      parentHash: '0xdeadbeef',
      parentFid: 7,
      createdAtSeconds: 89_231_200 + FARCASTER_EPOCH_UNIX_SECONDS,
    });
    expect(parsed.events[1]).toMatchObject({
      kind: 'delete',
      hash: '0xdeadbeef',
      eventTimestampSeconds: 89_231_250 + FARCASTER_EPOCH_UNIX_SECONDS,
    });
    expect(parsed.events[2]).toMatchObject({
      kind: 'upsert',
      hash: '0xcafebabe',
      createdAtSeconds: 100 + FARCASTER_EPOCH_UNIX_SECONDS,
    });
  });

  it('ignores unknown event shapes safely and rejects non-object JSON payloads', () => {
    const body = {
      events: [
        {
          type: 'UNKNOWN',
          id: 99,
        },
        {
          type: 'HUB_EVENT_TYPE_MERGE_MESSAGE',
          id: 'bad',
          mergeMessageBody: {
            message: null,
          },
        },
      ],
    };

    const parsed = parseEventsResponse(JSON.stringify(body));
    expect(parsed.events).toHaveLength(0);
    expect(parsed.receivedCount).toBe(2);
    expect(parsed.hasMore).toBe(false);
    expect(parsed.cursor.fromEventId).toBe(0n);

    expect(() => parseEventsResponse('null')).toThrow('Hypersnap response must be a JSON object');
    expect(() => parseEventsResponse('[]')).toThrow('Hypersnap response must be a JSON object');
  });
});

describe('config state', () => {
  it('reads and writes poller state', () => {
    const state = parsePollerState('{"fromEventId":"123","pageToken":"abc"}');
    const cursor = cursorFromState(state);
    expect(cursor.fromEventId).toBe(123n);
    expect(cursor.pageToken).toBe('abc');
  });

  it('falls back on malformed state', () => {
    const state = parsePollerState('bad-json');
    expect(state.fromEventId).toBe('0');
    expect(state.pageToken).toBe(null);
  });
});
