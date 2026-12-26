// Strictly after the previous version, even if this device's clock is behind the one that wrote it.
function timestampAfter(previous) {
  const last = Date.parse(previous);
  return new Date(Number.isFinite(last) ? Math.max(Date.now(), last + 1) : Date.now()).toISOString();
}

/**
 * LocalStorage を使用したメモデータのリポジトリ
 */
export const MemoRepository = {
  STORAGE_KEY: 'dqw_memo_data',
  DELETED_KEY: 'dqw_memo_deleted',

  // ユーザー操作による保存・削除の通知先（同期のマージ書き戻しでは呼ばない）
  onChange: null,

  // 全メモの取得
  getAll: function() {
    const raw = localStorage.getItem(this.STORAGE_KEY);
    if (!raw) return [];

    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error('メモデータの読み込みに失敗しました', error);
      return [];
    }
  },

  // 新規作成
  save: function(memo) {
    const todos = this.getAll();
    const newMemo = {
      ...memo,
      id: Date.now().toString(),
      updated: new Date().toISOString()
    };
    todos.push(newMemo);
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(todos));
    this.onChange?.();
    return newMemo;
  },

  // 特定のメモを取得
  getById: function(id) {
    const todos = this.getAll();
    return todos.find(function(m) { return m.id === id; }) || null;
  },

  // 更新
  update: function(id, updatedMemo) {
    const todos = this.getAll();
    const index = todos.findIndex(function(m) { return m.id === id; });
    if (index !== -1) {
      todos[index] = { ...todos[index], ...updatedMemo, updated: timestampAfter(todos[index].updated) };
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(todos));
      this.onChange?.();
      return todos[index];
    }
    return null;
  },

  // 削除（他端末から復活しないよう削除記録も残す）
  delete: function(id) {
    const before = this.getAll();
    const target = before.find(function(m) { return m.id === id; });
    const todos = before.filter(function(m) { return m.id !== id; });
    // メモを先に減らし、容量不足でも削除できるようにする
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(todos));
    if (target) {
      const deleted = this.getDeleted().filter(function(d) { return d.id !== id; });
      deleted.push({ id: id, deletedAt: timestampAfter(target.updated) });
      try {
        localStorage.setItem(this.DELETED_KEY, JSON.stringify(deleted));
      } catch (error) {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(before));
        throw error;
      }
      this.onChange?.();
    }
    return true;
  },

  // 削除記録（tombstone）の取得
  getDeleted: function() {
    try {
      const parsed = JSON.parse(localStorage.getItem(this.DELETED_KEY));
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error('削除記録の読み込みに失敗しました', error);
      return [];
    }
  },

  // 同期用: 現在のローカルデータ一式
  snapshot: function() {
    return { memos: this.getAll(), deleted: this.getDeleted() };
  },

  // 同期用: マージ結果の書き戻し。同期対象外の項目は保持する
  replaceAll: function(memos, deleted) {
    const current = new Map(this.getAll().filter(Boolean).map(function(m) { return [String(m.id), m]; }));
    const next = memos.map(function(m) { return { ...current.get(m.id), ...m }; });
    localStorage.setItem(this.DELETED_KEY, JSON.stringify(deleted));
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(next));
  }
};
