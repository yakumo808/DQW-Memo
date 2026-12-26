// Drive sync layered over the local memo repository. localStorage stays the working copy.
// No imports: storage and network are injected, so the module can be tested alone.
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const time = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const iso = value => new Date(time(value)).toISOString();

function normalizeMemo(memo) {
  return {
    id: String(memo.id),
    title: String(memo.title ?? ''),
    content: String(memo.content ?? ''),
    pageSeconds: [2, 3, 4, 5].includes(memo.pageSeconds) ? memo.pageSeconds : 3,
    updated: iso(memo.updated)
  };
}

function normalize({ memos, deleted }) {
  return {
    memos: memos.filter(memo => memo?.id).map(normalizeMemo),
    deleted: deleted.filter(item => item?.id).map(item => ({ id: String(item.id), deletedAt: iso(item.deletedAt) }))
  };
}

/** Newest version of each id wins (Drive on a tie); a tombstone removes anything not newer than it. */
export function mergeMemos(local, remote, now = Date.now()) {
  const a = normalize(local), b = normalize(remote);
  const memos = new Map(), deleted = new Map();
  for (const memo of [...b.memos, ...a.memos]) {
    const known = memos.get(memo.id);
    if (!known || time(memo.updated) > time(known.updated)) memos.set(memo.id, memo);
  }
  for (const item of [...b.deleted, ...a.deleted]) {
    const known = deleted.get(item.id);
    if (!known || time(item.deletedAt) > time(known.deletedAt)) deleted.set(item.id, item);
  }
  for (const [id, item] of deleted) {
    const memo = memos.get(id);
    if (memo && time(memo.updated) > time(item.deletedAt)) deleted.delete(id);
    else memos.delete(id);
  }
  return {
    memos: [...memos.values()],
    // Expired tombstones still apply above; they are only dropped from the result.
    deleted: [...deleted.values()].filter(item => time(item.deletedAt) >= now - TOMBSTONE_RETENTION_MS)
  };
}

function sameContent(a, b) {
  const key = source => {
    const { memos, deleted } = normalize(source);
    const byId = (x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
    return JSON.stringify([memos.sort(byId), deleted.sort(byId)]);
  };
  return key(a) === key(b);
}

/**
 * repository: { snapshot(), replaceAll(memos, deleted) }
 * api: { connect(setStatus), load(), save(payload) }
 * onStatus({ state, text }): state is syncing | synced | pending | error
 */
export function createMemoSync({ repository, api, onStatus = () => {}, onMerged = () => {}, delay = 2000 }) {
  let remote = null; // Drive content as last loaded or saved here; null means never save automatically.
  let timer = null;
  let queue = Promise.resolve();

  async function pull() {
    const data = await api.load();
    remote = data.exists ? data : null;
  }

  // Merging against the known Drive content also restores memos that vanished without a tombstone.
  // Synchronous on purpose: no edit can land between reading and writing local data.
  function reconcile() {
    const local = repository.snapshot();
    const merged = mergeMemos(local, remote || { memos: [], deleted: [] });
    if (!sameContent(local, merged)) {
      repository.replaceAll(merged.memos, merged.deleted);
      onMerged();
    }
    return merged;
  }

  async function run(manual) {
    const syncing = text => onStatus({ state: 'syncing', text });
    syncing('Drive同期中…');
    if (manual) await api.connect(syncing);
    // A failed load throws here, before anything can be saved over newer Drive data.
    if (manual || !remote) await pull();
    for (let attempt = 0; ; attempt++) {
      if (!remote && !manual) {
        onStatus({ state: 'pending', text: '未同期（「今すぐ同期」で初回アップロード）' });
        return;
      }
      const merged = reconcile();
      if (remote && sameContent(merged, remote)) break;
      try {
        const { updatedAt } = await api.save({ version: 1, ...merged, baseUpdatedAt: remote?.updatedAt ?? null });
        remote = { ...merged, updatedAt };
        break;
      } catch (error) {
        if (error.code !== 'MEMOS_CONFLICT' || attempt > 0) throw error;
        await pull();
      }
    }
    if (timer !== null) { // Edited while this run was in flight.
      onStatus({ state: 'pending', text: '未同期' });
      return;
    }
    const clock = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    onStatus({ state: 'synced', text: `Drive同期済み ${clock}` });
  }

  function sync(manual = false) {
    clearTimeout(timer);
    timer = null;
    queue = queue.then(() => run(manual)).catch(error => {
      // Our own errors carry Japanese guidance; TypeError, DOMException etc. do not.
      const reason = error?.name === 'Error' ? error.message : 'Driveと同期できませんでした';
      onStatus({ state: 'error', text: `未同期（端末内には保存済み）: ${reason}` });
    });
    return queue;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => sync(), delay);
    onStatus({ state: 'pending', text: '未同期' });
  }

  return { sync, schedule };
}
