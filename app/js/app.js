import { copyText } from './ui/clipboard.js';
import { state } from './core/app_state.js';
import { ListUI, DEV_VERSION } from './ui/list.js?v=0.9.1';
import { EditorUI } from './ui/editor.js?v=0.9.1';
import { MemoRepository } from './api.js?v=0.9.1';
import { VideoPipController } from './core/video_pip.js';
import { createMemoVideoSource } from './core/memo_video.js?v=0.9.1';
import { connectDrive, loadMemosFromDrive, saveMemosToDrive, saveVideoToDrive } from './core/google_drive_client.js?v=0.9.1';
import { createMemoSync } from './core/memo_sync.js?v=0.9.1';
import { VideoCache } from './core/video_cache.js';
// 案A floating / captureStream は保持・既定OFF

const VIDEO_STYLE_VERSION = 'pages-v2';

const appContainer = document.getElementById('app');
const videoPip = new VideoPipController('pip-video');
// LRU touches update access metadata only; new video records store bytes.
const CACHE_ACCESS_TOUCH_ENABLED = true;
const videoCache = new VideoCache({ touchOnRead: CACHE_ACCESS_TOUCH_ENABLED });

/** @type {{ setStatus?: function, setPipLabel?: function } | null} */
let editorApi = null;

let listApi = null;
let syncStatus = { state: 'pending', text: '未同期' };
const memoSync = createMemoSync({
  repository: MemoRepository,
  api: { connect: connectDrive, load: loadMemosFromDrive, save: saveMemosToDrive },
  onStatus: status => {
    syncStatus = status;
    listApi?.setSyncStatus(status);
  },
  onMerged: () => listApi?.refresh()
});
MemoRepository.onChange = () => memoSync.schedule();

const renderState = {
  status: 'idle', // idle, checking, rendering, waiting-pip, ready, error
  prepareSource: '', // cache | server | direct | ''
  cacheWarning: '',
  contentHash: '',
  preparedHash: '',
  videoUrl: '',
  serverUrl: '',
  objectUrl: '',
  activeRequestHash: '',
  failurePhase: '', // cache, render, prepare, pip
  errorMessage: '',
  jobId: '',
};

let editorDraft = { title: '', content: '' };
let requestGeneration = 0;
// One video element/controller: never share an in-flight prepare across requests.
let prepareQueue = Promise.resolve();
const retiredObjectUrls = new Set();
const lifecycleWaiters = new Set();
let pipStarting = false;

function isPipActive() {
  const v = videoPip.video;
  return !!v && (document.pictureInPictureElement === v ||
    v.webkitPresentationMode === 'picture-in-picture');
}

function cleanupRetiredUrls() {
  const v = videoPip.video;
  for (const url of retiredObjectUrls) {
    const attached = v && (v.getAttribute('src') === url || v.currentSrc === url);
    if (attached && (pipStarting || isPipActive())) continue;
    if (v && v.getAttribute('src') === url) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    URL.revokeObjectURL(url);
    retiredObjectUrls.delete(url);
    log(`Object URL cleanup: ${url}`);
  }
}

function notifyVideoLifecycle() {
  cleanupRetiredUrls();
  for (const resolve of lifecycleWaiters) resolve();
  lifecycleWaiters.clear();
}

for (const event of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) {
  videoPip.video?.addEventListener(event, notifyVideoLifecycle);
}

function retireObjectUrl(url) {
  if (!url) return;
  retiredObjectUrls.add(url);
  cleanupRetiredUrls();
}

const normalizeDraft = (draft) => ({
  title: (draft && draft.title) || '',
  content: (draft && draft.content) || '',
  pageSeconds: [2,3,4,5].includes(draft?.pageSeconds) ? draft.pageSeconds : 3
});

const makeSignature = (draft) => {
  const next = normalizeDraft(draft);
  return JSON.stringify([VIDEO_STYLE_VERSION, next.title, next.content, next.pageSeconds]);
};

const currentSignature = () => makeSignature(editorDraft);

function snapshotRequest() {
  return Object.freeze({
    memoId: state.selectedMemo?.id ?? null,
    title: editorDraft.title,
    content: editorDraft.content,
    pageSeconds: editorDraft.pageSeconds,
    hash: currentSignature(),
    generation: requestGeneration,
  });
}

function isCurrentRequest(request) {
  return request.generation === requestGeneration &&
    state.currentView === 'editor' &&
    request.memoId === (state.selectedMemo?.id ?? null) &&
    request.title === editorDraft.title && request.content === editorDraft.content && request.pageSeconds === editorDraft.pageSeconds;
}

function resetPreparedState() {
  renderState.status = 'idle';
  renderState.prepareSource = '';
  renderState.cacheWarning = '';
  renderState.contentHash = '';
  renderState.preparedHash = '';
  renderState.videoUrl = '';
  renderState.serverUrl = '';
  renderState.activeRequestHash = '';
  renderState.failurePhase = '';
  renderState.errorMessage = '';
  renderState.jobId = '';
}

function revokeCurrentObjectUrl() {
  if (renderState.objectUrl) {
    const url = renderState.objectUrl;
    renderState.objectUrl = '';
    retireObjectUrl(url);
  }
}

function invalidateReadyState() {
  requestGeneration += 1;
  revokeCurrentObjectUrl();
  resetPreparedState();
  notifyVideoLifecycle();
  syncEditorUi();
}

function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  const logBox = document.getElementById('log-box');
  if (logBox) {
    const el = document.createElement('div');
    el.className = 'log-entry';
    el.textContent = line;
    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }
  try {
    console.log(line);
  } catch (_) {
    /* ignore */
  }
}

function statusText() {
  if (renderState.status === 'waiting-pip') return '現在のPiPを終了すると新しい動画を準備します';
  if (renderState.status === 'checking') return 'キャッシュ確認中…';
  if (renderState.status === 'rendering') return '動画生成中…';
  if (renderState.status === 'ready') {
    if (renderState.prepareSource === 'cache') {
      return 'キャッシュから準備完了';
    }
    if (renderState.prepareSource === 'direct') {
      return '新規生成成功／' + renderState.cacheWarning + '／Blob直接利用で準備完了';
    }
    return '新規生成して準備完了（キャッシュ保存成功）';
  }
  if (renderState.status === 'error') {
    if (renderState.failurePhase === 'cache') return 'キャッシュエラー: ' + (renderState.errorMessage || 'unknown');
    if (renderState.failurePhase === 'render') return '動画生成失敗: ' + (renderState.errorMessage || 'unknown');
    if (renderState.failurePhase === 'prepare') return '動画準備失敗: ' + (renderState.errorMessage || 'unknown');
    if (renderState.failurePhase === 'pip') return 'PiP開始失敗: ' + (renderState.errorMessage || 'unknown');
    return '失敗: ' + (renderState.errorMessage || 'unknown');
  }
  return '動画を準備してください';
}

function pipLabel() {
  if (renderState.status === 'waiting-pip') return 'PiP終了待ち';
  if (renderState.status === 'checking' || renderState.status === 'rendering') return '準備中…';
  if (renderState.status === 'ready') return 'PiPで表示';
  if (renderState.status === 'error') return '再試行';
  return '動画を準備';
}

function syncEditorUi() {
  if (!editorApi) return;
  if (editorApi.setStatus) editorApi.setStatus(statusText(), renderState.status);
  if (editorApi.setPipLabel) editorApi.setPipLabel(pipLabel());
}

function loadBlobIntoVideo(blob, request, prepareSource, meta) {
  const pending = prepareQueue.then(() => prepareBlob(blob, request, prepareSource, meta));
  prepareQueue = pending.catch(() => {});
  return pending;
}

async function prepareBlob(blob, request, prepareSource, meta) {
  if (!isCurrentRequest(request)) return;
  // Preserve the visible PiP's src, not just its URL registration.
  while (pipStarting || isPipActive()) {
    renderState.status = 'waiting-pip';
    syncEditorUi();
    await new Promise(resolve => lifecycleWaiters.add(resolve));
    if (!isCurrentRequest(request)) return;
  }
  renderState.status = 'rendering';
  syncEditorUi();
  const { hash } = request;
  if (!(blob instanceof Blob) || blob.size <= 0) {
    throw new Error('invalid blob');
  }

  let nextObjectUrl = URL.createObjectURL(blob);
  const supersededUrls = [];
  log(`${prepareSource.toUpperCase()} OBJECT URL ${nextObjectUrl} generation=${request.generation} type=${blob.type} size=${blob.size}`);

  let applied = false;
  try {
    let prep;
    const attempts = prepareSource === 'cache' && !meta?.bytesFormat ? 4 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (!isCurrentRequest(request)) return;
      // A retry stays in this serialized operation and retains the same Blob URL.
      if (pipStarting || isPipActive()) throw new Error('PiP active before prepare');
      if (attempt === 3) {
        const oldUrl = nextObjectUrl;
        nextObjectUrl = URL.createObjectURL(blob);
        supersededUrls.push(oldUrl);
        log(`CACHE URL REFRESH sameBlob=true old=${oldUrl} new=${nextObjectUrl} generation=${request.generation} type=${blob.type} size=${blob.size}`);
      }
      if (attempt === 4) {
        log(`CACHE BLOB REBUILD START generation=${request.generation} old=${nextObjectUrl} size=${blob.size} type=${blob.type}`);
        let rebuilt;
        try {
          const bytes = await blob.arrayBuffer();
          if (!isCurrentRequest(request)) { log(`BLOB REBUILD INTERRUPTED stale=true generation=${request.generation}`); return; }
          rebuilt = new Blob([bytes], { type: blob.type || 'video/mp4' });
          if (rebuilt.size !== blob.size) throw new Error(`size mismatch original=${blob.size} rebuilt=${rebuilt.size}`);
          log(`CACHE BLOB REBUILD READY generation=${request.generation} sizeMatch=${rebuilt.size === blob.size} typeMatch=${rebuilt.type === blob.type}`);
          log(`REBUILT BLOB size=${rebuilt.size} type=${rebuilt.type} originalSize=${blob.size} originalType=${blob.type}`);
        } catch (error) {
          log(`BLOB REBUILD FAILED / FALLBACK TO RENDER stage=arrayBuffer-or-construction generation=${request.generation} stale=${!isCurrentRequest(request)} error=${String(error)}`);
          if (!isCurrentRequest(request)) return;
          throw error;
        }
        while (pipStarting || isPipActive()) {
          renderState.status = 'waiting-pip'; syncEditorUi();
          await new Promise(resolve => lifecycleWaiters.add(resolve));
          if (!isCurrentRequest(request)) return;
        }
        const oldUrl = nextObjectUrl;
        nextObjectUrl = URL.createObjectURL(rebuilt);
        supersededUrls.push(oldUrl);
        log(`REBUILT BLOB OBJECT URL old=${oldUrl} new=${nextObjectUrl} generation=${request.generation}`);
        renderState.status = 'rendering'; syncEditorUi();
      }
      const label = attempt === 4 ? 'rebuilt-blob' : attempt === 3 ? 'refreshed-url' : `${attempt}/${Math.min(attempts, 2)}`;
      const started = performance.now();
      log(`PREPARE ATTEMPT ${label} url=${nextObjectUrl} generation=${request.generation} stale=false type=${blob.type} size=${blob.size}`);
      try {
        prep = await videoPip.prepare(nextObjectUrl);
      } catch (error) {
        prep = { ok: false, reason: 'prepare-exception', message: String(error) };
      }
      if (!prep || typeof prep.ok !== 'boolean') prep = { ok: false, reason: 'invalid-prepare-result' };
      const stale = !isCurrentRequest(request);
      log(`ATTEMPT ${attempt} RESULT url=${nextObjectUrl} generation=${request.generation} stale=${stale} elapsedMs=${Math.round(performance.now() - started)} ok=${prep.ok} reason=${prep.reason || ''}`);
      if (stale) { log(`PREPARE INTERRUPTED stale=true url=${nextObjectUrl}`); return; }
      if (prep.ok) {
        if (attempt > 1) log(`${attempt === 4 ? 'BLOB REBUILD RECOVERED' : attempt === 3 ? 'URL REFRESH RECOVERED' : 'RETRY RECOVERED'} url=${nextObjectUrl} generation=${request.generation}`);
        break;
      }
      if (!videoPip.video || prep.reason === 'video-missing') {
        log(`PREPARE NOT RETRYABLE reason=video-missing url=${nextObjectUrl}`);
        break;
      }
      if (attempt === attempts) break;
      if (attempt === 1) log(`CACHE PREPARE RETRY reason=${prep.reason || 'unspecified'} sameBlob=true sameUrl=true url=${nextObjectUrl} generation=${request.generation}`);
    }
    if (!prep.ok) {
      if (supersededUrls.length) log(`BLOB REBUILD FAILED / FALLBACK TO RENDER stage=prepare url=${nextObjectUrl} generation=${request.generation}`);
      throw new Error(prep.message || 'prepare failed');
    }
    revokeCurrentObjectUrl();
    renderState.objectUrl = nextObjectUrl;
    applied = true;
  } finally {
    for (const url of supersededUrls) retireObjectUrl(url);
    if (!applied) {
      retireObjectUrl(nextObjectUrl);
    }
  }

  renderState.contentHash = hash;
  renderState.preparedHash = hash;
  renderState.prepareSource = prepareSource;
  renderState.videoUrl = nextObjectUrl;
  renderState.serverUrl = (meta && meta.serverUrl) || '';
  renderState.jobId = (meta && meta.jobId) || '';
  renderState.failurePhase = '';
  renderState.errorMessage = '';
  renderState.status = 'ready';
  syncEditorUi();

  const v = document.getElementById('pip-video');
  if (v) {
    log(`prepared readyState=${v.readyState} videoWidth=${v.videoWidth} videoHeight=${v.videoHeight}`);
  }
}

const memoVideoSource = createMemoVideoSource({ videoCache, isCurrentRequest, log, renderState, syncEditorUi });
async function prepareFromCacheOrRender(request) {
  let video = await memoVideoSource.acquire(request);
  if (!video || !isCurrentRequest(request)) return;
  try {
    await loadBlobIntoVideo(video.blob, request, video.source, video.meta);
  } catch (error) {
    if (!isCurrentRequest(request)) return;
    if (video.source !== 'cache') throw error;
    log(`FALLBACK TO RENDER generation=${request.generation} reason=cache-prepare-failed`);
    log(`CACHE PREPARE FAILED ${request.hash}: ${error.message}`);
    await memoVideoSource.deleteBroken(request);
    video = await memoVideoSource.render(request);
    if (!video || !isCurrentRequest(request)) return;
    await loadBlobIntoVideo(video.blob, request, video.source, video.meta);
  }
  if (!isCurrentRequest(request)) return;
  renderState.activeRequestHash = '';
  syncEditorUi();
}

async function startPreparedPip(request) {
  if (!renderState.videoUrl) {
    renderState.status = 'idle';
    renderState.failurePhase = '';
    renderState.errorMessage = '';
    syncEditorUi();
    return;
  }

  renderState.status = 'rendering';
  renderState.failurePhase = 'pip';
  renderState.errorMessage = '';
  syncEditorUi();

  pipStarting = true;
  let result;
  try {
    result = await videoPip.startPip();
  } finally {
    pipStarting = false;
    notifyVideoLifecycle();
  }
  if (!isCurrentRequest(request)) return;
  if (result.ok) {
    renderState.status = 'ready';
    renderState.failurePhase = '';
    renderState.errorMessage = '';
    syncEditorUi();
    return;
  }

  renderState.status = 'error';
  renderState.failurePhase = 'pip';
  renderState.errorMessage = result.message || 'pip failed';
  syncEditorUi();
}

const render = () => {
  editorApi = null;
  listApi = null;
  invalidateReadyState();
  appContainer.innerHTML = '';

  if (state.currentView === 'list') {
    listApi = ListUI(appContainer, (id) => {
      if (!id) {
        const newMemo = { title: '', content: '' };
        const saved = MemoRepository.save(newMemo);
        state.selectMemo(saved);
        render();
      } else {
        const memo = MemoRepository.getById(id);
        state.selectMemo(memo);
        render();
      }
    }, () => {
      state.selectedMemo = null;
      editorDraft = normalizeDraft({ title: '', content: '' });
      invalidateReadyState();
    }, () => memoSync.sync(true));
    listApi.setSyncStatus(syncStatus);
    return;
  }

  if (state.currentView === 'editor') {
    editorDraft = normalizeDraft(state.selectedMemo || { title: '', content: '' });

    editorApi = EditorUI(appContainer, state.selectedMemo, {
      onBack: () => {
        state.setView('list');
        render();
      },
      onSaved: (savedMemo) => {
        if (savedMemo) {
          state.selectedMemo = savedMemo;
          editorDraft = normalizeDraft(savedMemo);
        }
        state.setView('list');
        render();
      },
      onChange: (draft) => {
        editorDraft = normalizeDraft(draft);
        invalidateReadyState();
      },
      onDrive: async (savedMemo, setStatus) => {
        state.selectedMemo = savedMemo;
        const request = Object.freeze({ ...savedMemo, memoId: savedMemo.id,
          hash: makeSignature(savedMemo), generation: 'drive' });
        const driveState = {};
        const source = createMemoVideoSource({ videoCache, renderState: driveState, log });
        const video = await source.acquire(request);
        if (!video) throw new Error(driveState.errorMessage || '動画生成に失敗しました');
        return saveVideoToDrive(video.blob, savedMemo, setStatus);
      },
      onPip: async (memo) => {
        editorDraft = normalizeDraft(memo);
        let request = snapshotRequest();
        try {
          const nextHash = request.hash;

          if (renderState.status === 'ready' && renderState.preparedHash === nextHash) {
            await startPreparedPip(request);
            return;
          }

          if (renderState.status === 'rendering' || renderState.status === 'checking' || renderState.status === 'waiting-pip') {
            syncEditorUi();
            return;
          }

          if (renderState.status === 'error' && renderState.preparedHash === nextHash && renderState.prepareSource) {
            await startPreparedPip(request);
            return;
          }

          invalidateReadyState();
          request = snapshotRequest();
          renderState.contentHash = nextHash;
          await prepareFromCacheOrRender(request);
        } catch (error) {
          if (!isCurrentRequest(request)) return;
          const message = error instanceof Error ? error.message : String(error);
          log(`PREPARE ERROR ${message}`);
          renderState.status = 'error';
          renderState.failurePhase = 'prepare';
          renderState.errorMessage = message || 'cache key error';
          renderState.activeRequestHash = '';
          syncEditorUi();
        }
      }
    });

    syncEditorUi();
  }
};

// Diagnostic only; never use UA classification to choose playback behavior.
const diagnosticUa = navigator.userAgent;
const diagnosticBrowser = /CriOS|Chrome\//.test(diagnosticUa) && !/Edg|OPR/.test(diagnosticUa) ? 'Chrome' :
  /Safari\//.test(diagnosticUa) && !/CriOS|Chrome|FxiOS|Edg|OPR/.test(diagnosticUa) ? 'Safari' : 'その他';
log(`ENV browser=${diagnosticBrowser}`);
log(`ENV app=${DEV_VERSION}`);
log(`ENV userAgent=${diagnosticUa}`);
log(`ENV platform=${navigator.platform || 'unknown'} iOS=${(/(?:CPU(?: iPhone)? OS|iPhone OS) ([\d_]+)/.exec(diagnosticUa) || [])[1] || 'unknown'}`);

render();
memoSync.sync();


// Capture text before feedback; preserve line breaks even while details is closed.
const copyLogButton = document.getElementById('copy-log');
let copyFeedbackTimer;
copyLogButton?.addEventListener('click', async () => {
  const box = document.getElementById('log-box');
  const text = Array.from(box?.childNodes || []).map(node => node.textContent).join('\n');
  const feedback = document.getElementById('copy-log-status');
  copyLogButton.disabled = true;
  clearTimeout(copyFeedbackTimer);
  try {
    await copyText(text);
    feedback.textContent = 'コピーしました';
  } catch (error) {
    feedback.textContent = 'コピーに失敗しました';
  } finally {
    copyLogButton.disabled = false;
    copyFeedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 2500);
  }
});
