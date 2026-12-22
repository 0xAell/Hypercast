// Run the same TS rule as the UI and the reducer in a restored Jillclimb snapshot.
// Fake one response per refresh so the real parser, store and counters also run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { HypersnapCastFeed } from '../../src/hypersnap-feed.ts';
import { asScript, call, replay } from './engine.mjs';

function permutations(xs) {
  if (xs.length === 0) return [[]];
  return xs.flatMap((x, i) => permutations(xs.filter((_, j) => i !== j)).map(tail => [x, ...tail]));
}

const event = (offset, deleting = false) => [String(9007199254740992n + BigInt(offset)), deleting];
const tail = [event(2), event(6), event(6), event(6, true)];
const cases = [
  [event(1), event(2, true), event(3), event(3, true)],
  [event(1, true), event(2), event(4, true), event(5)],
].flatMap((set, i) =>
  permutations(set).map((steps, j) => ({ name: (i ? 'revive' : 'remove') + '-' + j, steps }))
);

const source = readFileSync(new URL('../../spacetimedb/src/cast-order.ts', import.meta.url), 'utf8');
// Bound snapshot restores per child on slower machines.
const parts = [cases.slice(0, 24), cases.slice(24)].map(batch =>
  replay({
    setup: [
      asScript(stripTypeScriptTypes(source)),
      `
    let version;
    let deleted=false;
    function schedule(steps) {
      return steps.map(([id, removing])=>{
        let added=0,updated=0,removed=0;
        const incoming=BigInt(id);
        if(acceptsCast(version,deleted,incoming,removing)){
          if(removing) removed=version!==undefined && !deleted ? 1:0;
          else if(version===undefined) added=1;
          else updated=1;
          version=incoming;
          deleted=removing;
        }
        return [deleted?null:String(version),added,updated,removed];
      });
    }`,
    ],
    branches: batch.map(({ name, steps }) => ({
      name,
      expr: call('schedule', steps),
      then: call('schedule', tail),
    })),
  })
);
const rows = parts.flatMap(part => part.rows);

function response([id, removing]) {
  const hash = '0xace';
  const message = removing
    ? { hash: '0xf00', data: { type: 'MESSAGE_TYPE_CAST_REMOVE', castRemoveBody: { targetHash: hash } } }
    : {
        hash,
        data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: 1, timestamp: 1711000000, castAddBody: { text: id } },
      };
  return Response.json({
    events: [{ type: 'HUB_EVENT_TYPE_MERGE_MESSAGE', id, mergeMessageBody: { message } }],
  });
}

const originalFetch = globalThis.fetch;
let checked = 0;
try {
  assert.equal(rows.length, cases.length);
  for (const [i, branch] of rows.entries()) {
    const feed = new HypersnapCastFeed({
      baseUrl: 'https://feed.invalid',
      timeoutMs: 1000,
      pageSize: 5,
      maxPages: 1,
    });
    const { name, steps } = cases[i];
    const prefix = [];
    const guest = [...branch.value, ...branch.next];
    assert.equal(branch.name, name);
    assert.equal(guest.length, steps.length + tail.length);
    for (const [j, step] of [...steps, ...tail].entries()) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return response(step);
      };
      const { added, updated, removed, totalVisible } = await feed.refresh();
      assert.equal(calls, 1);
      const visible = feed.rows[0]?.eventId.toString() ?? null;
      assert.deepEqual(guest[j], [visible, added, updated, removed], name + ' step ' + j);
      // Independent oracle over all observations so far, including delete ties.
      prefix.push(step);
      const newest = prefix.reduce((a, b) => (BigInt(a[0]) > BigInt(b[0]) ? a : b))[0];
      const expected = prefix.some(([id, d]) => id === newest && d) ? null : newest;
      assert.equal(visible, expected, name + ' step ' + j);
      assert.equal(feed.rows[0]?.text ?? null, expected);
      assert.equal(totalVisible, expected === null ? 0 : 1);
      checked++;
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}
console.log(
  JSON.stringify({
    orders: rows.length,
    checked,
    snapshotBytes: parts[0].snapshotBytes,
    engine: parts[0].engineHash,
    plans: parts.map(p => p.planHash),
    trace: process.argv.includes('--trace')
      ? rows.map(({ name, value, next }, i) => ({
          name,
          events: [...cases[i].steps, ...tail],
          states: [...value, ...next],
        }))
      : undefined,
  })
);
