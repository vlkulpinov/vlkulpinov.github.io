// Run from the repository root with node --test tests/subt-pace.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const html = require('node:fs').readFileSync('subt-pace/index.html', 'utf8');
const source = html.slice(html.indexOf('const PaceData ='), html.indexOf('const PaceFit ='));
const api = new Function(source + ';return PaceData')();
const run = (id, date, extra = {}) => ({ id, type: 'Run', name: 'subT 2k', start_date_local: date, ...extra });
const details = {
  icu_intervals: [
    { type: 'RECOVERY', average_speed: 1 },
    { type: 'WORK', average_speed: 4 },
    { type: 'WORK', average_speed: 5 }
  ]
};
function load(from, to, list, options = {}) {
  const get = async (path) => {
    if (path === 'athlete/0') return {};
    if (path.includes('/activities?')) return list(new URL(path, 'https://intervals.icu').searchParams);
    if (path.startsWith('activity/')) return details;
    throw Error(path);
  };
  return api.load('test', '0', from, to, { get, ...options });
}
test('calendar windows include leap day, partial months and year boundary', () => {
  assert.deepEqual(api.dateWindows('2023-12-31', '2024-03-01'), [
    ['2024-03-01', '2024-03-01'],
    ['2024-02-01', '2024-02-29'],
    ['2024-01-01', '2024-01-31'],
    ['2023-12-31', '2023-12-31']
  ]);
});
test('historical list includes late runs, excludes spillover, deduplicates IDs and orders coverage', async () => {
  const result = await load('2024-02-29', '2024-03-01', () => [
    run('b', '2024-03-01T23:59:59'),
    run('a', '2024-02-29T00:00:00'),
    run('a', '2024-02-29T00:00:00'),
    run('c', '2024-03-02T00:00:00')
  ]);
  assert.deepEqual(
    result.rows.map((a) => a.id),
    ['a', 'b']
  );
  assert.deepEqual(
    result.coverage.map((m) => [m.from, m.received, m.subt]),
    [
      ['2024-02-29', 1, 1],
      ['2024-03-01', 1, 1]
    ]
  );
  assert.equal(result.rows[0].pace, 225);
});
test('explicit limit and recursive split recover a capped descending list', async () => {
  const runs = Array.from({ length: 320 }, (_, i) =>
    run(String(i), '2024-04-0' + (4 - Math.floor(i / 80)) + 'T08:00:00')
  );
  const result = await load('2024-04-01', '2024-04-04', (query) => {
    const from = query.get('oldest').slice(0, 10),
      to = query.get('newest').slice(0, 10);
    return runs
      .filter((a) => a.start_date_local >= from && a.start_date_local < to)
      .slice(0, Number(query.get('limit')) || 100);
  });
  assert.equal(result.rows.length, 320);
});
test('a capped day fails visibly instead of reporting complete coverage', async () => {
  await assert.rejects(
    load('2024-01-01', '2024-01-01', () => Array.from({ length: 200 }, (_, i) => run(i, '2024-01-01'))),
    /limit reached/
  );
});
test('unusable dates and malformed list rows cannot poison valid history', async () => {
  const result = await load('2024-01-01', '2024-01-31', () => [
    null,
    run('bad', 23),
    run('missing', null),
    run('ok', '2024-01-10T12:00:00')
  ]);
  assert.deepEqual(
    result.rows.map((r) => r.id),
    ['ok']
  );
  assert.ok(result.warnings.length);
});
test('optional prior year cannot inflate selected coverage or discard selected results on failure', async () => {
  const result = await load(
    '2024-03-01',
    '2024-03-31',
    (q) => {
      const date = q.get('oldest').slice(0, 10);
      if (date < '2024-02-01') throw Error('offline');
      return [run(date, date + 'T10:00:00')];
    },
    { includePrior: true }
  );
  assert.equal(result.historyStart, '2024-02-01');
  assert.equal(result.rows.length, 2);
  assert.equal(result.coverage[0].subt, 1);
  assert.match(result.warnings.join(' '), /Optional history/);
});
test('linked event fallback, overrides, race, easy run and missing intervals', async () => {
  const date = '2024-05-10T08:00:00';
  const get = async (path) => {
    if (path === 'athlete/0') return {};
    if (path.includes('activities?'))
      return [
        run('a', date, { name: 'Morning', paired_event_id: 11, type: 'VirtualRun' }),
        run('b', date, { name: 'Custom' }),
        run('c', date, { name: 'Easy', moving_time: 2450, distance: 8200, average_heartrate: 130 }),
        run('d', date, { name: 'Event', race: true, elapsed_time: 1200, distance: 5000 }),
        run('e', date),
        { id: 'stub', start_date_local: date }
      ];
    if (path.includes('events?')) return [];
    if (path.endsWith('events/11')) return { id: 11, name: 'SubT 3k' };
    if (path.startsWith('activity/e?')) throw Error('intervals unavailable');
    return details;
  };
  const data = await load('2024-05-10', '2024-05-10', null, { get, overrides: new Map([['b', 'subT 1k']]) });
  assert.deepEqual(
    data.rows.map((r) => r.kind),
    ['subT 3k', 'subT 1k']
  );
  assert.equal(data.rows[0].indoor, true);
  assert.equal(data.easy_rows.length, 1);
  assert.equal(data.race_rows.length, 1);
  assert.equal(data.warnings.length, 2);
  assert.equal(data.incomplete, true);
});
test('bad dates fail before any network call', async () => {
  for (const [from, to] of [
    ['2024-02-30', '2024-03-01'],
    ['2026-01-01', '2025-01-01'],
    ['', '']
  ])
    await assert.rejects(load(from, to, null, { get: () => assert.fail() }), /valid date range/);
});
test('temporary failures retry the same read-only request with a bound', async () => {
  let calls = 0;
  const fetcher = async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    calls++;
    if (calls === 1) throw new TypeError('offline');
    if (calls === 2) return new Response('', { status: 429, headers: { 'Retry-After': '0' } });
    return Response.json([1]);
  };
  assert.deepEqual(await api.request('athlete/0', 'test', { fetcher, sleep: async () => {} }), [1]);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    api.request('athlete/0', 'test', {
      fetcher: async () => {
        calls++;
        return new Response('', { status: 503 });
      },
      sleep: async () => {}
    }),
    /503/
  );
  assert.equal(calls, 3);
});
test('no retry on invalid credentials or unexpected endpoint', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response('', { status: 401 });
  };
  await assert.rejects(api.request('athlete/0', 'test', { fetcher }), /401/);
  await assert.rejects(api.request('https://example.com', 'test', { fetcher }), /Invalid/);
  assert.equal(calls, 1);
});
test('empty history and alternate date response are distinguished', async () => {
  const empty = await load('2023-12-01', '2024-01-31', () => []);
  assert.equal(empty.coverage.length, 2);
  assert.equal(empty.activityCount, 0);
  assert.equal(empty.incomplete, false);
  const alternate = await load('2024-01-01', '2024-01-01', (q) =>
    q.get('oldest').includes('T') ? [] : [run('a', '2024-01-01T21:00:00Z')]
  );
  assert.equal(alternate.rows.length, 1);
});
test('reject incomplete JSON and honor long rate limits without an immediate retry', async () => {
  let calls = 0;
  const sleep = async () => {};
  await assert.rejects(
    api.request('athlete/0', 'test', {
      sleep,
      fetcher: async () => {
        calls++;
        return new Response('[');
      }
    }),
    /JSON/
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    api.request('athlete/0', 'test', {
      sleep,
      fetcher: async () => {
        calls++;
        return new Response('', { status: 429, headers: { 'Retry-After': '90' } });
      }
    }),
    /429/
  );
  assert.equal(calls, 1);
});
test('multi-year history is stable with out-of-order responses and limited concurrency', async () => {
  let active = 0,
    peak = 0;
  const get = async (path) => {
    if (path === 'athlete/0') return {};
    if (path.includes('activities?')) {
      const date = new URL(path, 'https://intervals.icu').searchParams.get('oldest').slice(0, 10);
      return Array.from({ length: 5 }, (_, i) => run(date + i, date + 'T0' + i + ':00:00'));
    }
    active++;
    peak = Math.max(active, peak);
    await new Promise((r) => setTimeout(r, path.includes('0?') ? 4 : 1));
    active--;
    return details;
  };
  const result = await load('2022-01-01', '2024-12-31', null, { get });
  assert.equal(result.rows.length, 180);
  assert.equal(result.coverage.length, 36);
  assert.ok(peak <= 3);
  assert.equal(active, 0);
  const ids = result.rows.map((r) => r.id);
  assert.deepEqual(ids, [...ids].sort());
});
test('failed month and expired credentials during details abort the sync', async () => {
  await assert.rejects(
    load('2024-02-01', '2024-03-31', (q) => {
      if (q.get('oldest').startsWith('2024-02')) throw Error('network');
      return [];
    }),
    /2024-02-01 through 2024-02-29/
  );
  await assert.rejects(
    load('2024-02-01', '2024-02-29', null, {
      get: async (path) => {
        if (path === 'athlete/0') return {};
        if (path.includes('activities?')) return [run('X', '2024-02-20')];
        throw Object.assign(Error('401'), { stopSync: true });
      }
    }),
    /401/
  );
});
test('HR efficiency range ignores rep one and rejects incomplete retained reps', () => {
  const reps = [
    { pace: 120, hr: null },
    { pace: 200, hr: 150 },
    { pace: 250, hr: 150 }
  ];
  assert.deepEqual(api.workRepEfficiencyRange(reps), { min: 1.6, max: 2 });
  assert.equal(api.workRepEfficiencyRange(reps.slice(0, 2)), null);
  reps[1].hr = null;
  assert.equal(api.workRepEfficiencyRange(reps), null);
});
