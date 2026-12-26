// Merge rules, local repository tombstones and sync orchestration; Drive API mocked, no browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const load = async path => import('data:text/javascript;base64,' +
  Buffer.from(await readFile(new URL(path, import.meta.url), 'utf8')).toString('base64'));
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
const { mergeMemos, createMemoSync } = await load('../app/js/core/memo_sync.js');
const { MemoRepository: repo } = await load('../app/js/api.js');

const DAY = 86400000, now = Date.now();
const at = offset => new Date(now + offset).toISOString();
const memo = (id, offset, content = id) => ({ id, title: 't' + id, content, pageSeconds: 3, updated: at(offset) });
const gone = (id, offset) => ({ id, deletedAt: at(offset) });
const contents = memos => Object.fromEntries(memos.map(m => [m.id, m.content]));

{
  const merged = mergeMemos(
    { memos: [memo('a', -10, 'local new'), memo('b', -20, 'local old'), memo('tie', -5, 'local'), memo('L', -1)], deleted: [] },
    { memos: [memo('a', -20, 'drive old'), memo('b', -10, 'drive new'), memo('tie', -5, 'drive'), memo('R', -1)], deleted: [] });
  assert.deepEqual(contents(merged.memos), { a: 'local new', b: 'drive new', tie: 'drive', L: 'L', R: 'R' });
  console.log('PASS merge keeps the newest version of each id and one-sided memos');
}
{
  const merged = mergeMemos({ memos: [memo('old', -20), memo('same', -10), memo('newer', -5), memo('expired', -100 * DAY)], deleted: [] },
    { memos: [], deleted: [gone('old', -10), gone('same', -10), gone('newer', -10), gone('expired', -91 * DAY), gone('kept', -89 * DAY)] });
  assert.deepEqual(merged.memos.map(m => m.id), ['newer']);
  assert.deepEqual(merged.deleted.map(d => d.id).sort(), ['kept', 'old', 'same']);
  const legacy = mergeMemos({ memos: [{ id: 5, title: 'x' }], deleted: [] }, { memos: [], deleted: [] }).memos[0];
  assert.deepEqual(legacy, { id: '5', title: 'x', content: '', pageSeconds: 3, updated: new Date(0).toISOString() });
  console.log('PASS tombstones, 90-day cleanup and legacy memo normalization');
}

const reset = (memos, deleted = []) => {
  store.clear();
  store.set(repo.STORAGE_KEY, JSON.stringify(memos));
  store.set(repo.DELETED_KEY, JSON.stringify(deleted));
};
{
  let changes = 0;
  repo.onChange = () => changes++;
  reset([{ ...memo('a', DAY), extra: 'kept' }]);  // Written by a device whose clock is ahead.
  const updated = repo.update('a', { content: 'edited' });
  assert.ok(Date.parse(updated.updated) > now + DAY);
  repo.replaceAll([{ ...memo('a', 2 * DAY) }], []);
  assert.equal(repo.getById('a').extra, 'kept');
  assert.equal(changes, 1);
  repo.delete('a');
  assert.equal(changes, 2);
  assert.ok(Date.parse(repo.getDeleted()[0].deletedAt) > now + 2 * DAY);
  repo.delete('missing');
  assert.equal(repo.getDeleted().length, 1);

  reset([memo('a', 0)]);
  const setItem = localStorage.setItem;
  localStorage.setItem = (k, v) => { if (k === repo.DELETED_KEY) throw new Error('quota'); setItem(k, v); };
  assert.throws(() => repo.delete('a'), /quota/);
  localStorage.setItem = setItem;
  assert.equal(repo.getAll().length, 1);
  repo.onChange = null;
  console.log('PASS repository records tombstones, notifies once, rolls back a failed delete');
}

// Mock server with the same optimistic check as the real one.
function drive(initial) {
  let revision = 1;
  const api = { file: initial ? { ...initial, updatedAt: 'r1' } : null, loads: 0, saves: 0, connects: 0, loadError: null, onSave: null,
    connect: async () => { api.connects++; },
    load: async () => {
      api.loads++;
      if (api.loadError) throw api.loadError;
      return structuredClone(api.file ? { exists: true, ...api.file } : { exists: false });
    },
    save: async payload => {
      api.saves++;
      api.onSave?.();
      if ((api.file?.updatedAt ?? null) !== payload.baseUpdatedAt) throw Object.assign(new Error('conflict'), { code: 'MEMOS_CONFLICT' });
      api.file = { memos: payload.memos, deleted: payload.deleted, updatedAt: 'r' + ++revision };
      return { updatedAt: api.file.updatedAt };
    } };
  return api;
}
const start = api => {
  const statuses = [];
  const sync = createMemoSync({ repository: repo, api, onStatus: s => statuses.push(s), delay: 20 });
  repo.onChange = () => sync.schedule();
  return { sync, last: () => statuses.at(-1) };
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

{
  reset([memo('local', -10), memo('removed', -30)]);
  const api = drive({ memos: [memo('remote', -10)], deleted: [gone('removed', -20)] });
  const { sync, last } = start(api);
  await sync.sync();
  assert.deepEqual(repo.getAll().map(m => m.id).sort(), ['local', 'remote']);
  assert.deepEqual(api.file.memos.map(m => m.id).sort(), ['local', 'remote']);
  assert.match(last().text, /^Drive同期済み \d{1,2}:\d{2}$/);
  assert.deepEqual([api.loads, api.saves, api.connects], [1, 1, 0]);
  await sync.sync();
  assert.equal(api.saves, 1);
  repo.update('local', { content: '1' }); repo.update('local', { content: '2' }); repo.delete('remote');
  assert.equal(last().state, 'pending');
  await pause(80);
  assert.equal(api.saves, 2);
  assert.deepEqual(contents(api.file.memos), { local: '2' });
  assert.ok(api.file.deleted.some(d => d.id === 'remote'));
  // Local storage lost without tombstones must not erase Drive.
  store.clear();
  await sync.sync();
  assert.deepEqual(contents(repo.getAll()), { local: '2' });
  console.log('PASS startup merge, no redundant save, debounced edits/deletes, lost storage restored');
}
{
  reset([memo('stale', -10)]);
  const api = drive({ memos: [memo('drive', -5)], deleted: [] });
  api.loadError = new Error('読み込み失敗');
  const { sync, last } = start(api);
  await sync.sync();
  repo.update('stale', { content: 'edit' });
  await pause(80);
  await sync.sync(true);
  assert.deepEqual([api.loads, api.saves, last().state], [3, 0, 'error']);
  assert.match(last().text, /読み込み失敗/);
  assert.deepEqual(contents(repo.getAll()), { stale: 'edit' });
  api.loadError = null;
  await sync.sync();
  assert.deepEqual(contents(api.file.memos), { stale: 'edit', drive: 'drive' });
  console.log('PASS failed load never saves; local data kept; later sync recovers');
}
{
  reset([memo('mine', -10)]);
  const api = drive({ memos: [], deleted: [] });
  const { sync, last } = start(api);
  await sync.sync();
  let conflicts = 1;
  const other = () => { if (conflicts-- > 0) api.file = { memos: [...api.file.memos, memo('other' + conflicts, 0)], deleted: [], updatedAt: 'x' + conflicts }; };
  api.onSave = other;
  api.saves = api.loads = 0;
  repo.update('mine', { content: 'edit' });
  await pause(80);
  assert.deepEqual([api.saves, api.loads, last().state], [2, 1, 'synced']);
  assert.deepEqual(contents(api.file.memos), { mine: 'edit', other0: 'other0' });
  conflicts = 5; api.saves = 0;
  repo.update('mine', { content: 'edit2' });
  await pause(80);
  assert.deepEqual([api.saves, last().state], [2, 'error']);
  assert.equal(repo.getById('mine').content, 'edit2');
  console.log('PASS 409 reloads, merges and retries exactly once');
}
{
  reset([memo('a', -10), memo('b', -10)]);
  const api = drive(null);
  const { sync, last } = start(api);
  await sync.sync();
  repo.update('a', { content: 'edit' });
  await pause(80);
  assert.deepEqual([api.saves, last().state], [0, 'pending']);
  await sync.sync(true);
  assert.deepEqual([api.saves, api.connects, last().state], [1, 1, 'synced']);
  assert.deepEqual(contents(api.file.memos), { a: 'edit', b: 'b' });
  api.onSave = () => { api.onSave = null; repo.update('b', { content: 'during save' }); };
  repo.update('a', { content: 'edit2' });
  await pause(120);
  assert.deepEqual(contents(api.file.memos), { a: 'edit2', b: 'during save' });
  assert.equal(last().state, 'synced');
  console.log('PASS first upload is manual only; edits during a save are uploaded next');
}
