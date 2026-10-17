// MP4 acquisition only. No video element, PiP queue, or Object URL ownership.
import { renderMemoVideo } from './video_render_client.js';
const VIDEO_STYLE_VERSION = 'pages-v2';
const CACHE_ACCESS_TOUCH_ENABLED = true;
export function createMemoVideoSource({ videoCache, isCurrentRequest = () => true,
  log = () => {}, renderState = {}, syncEditorUi = () => {} }) {
  // Standard cache writes persist ArrayBuffer bytes. Legacy Blobs remain read-compatible.
  // Conversion failure affects caching only; the original Blob remains playable.
  async function bytesForCache(blob, request) {
    log(`CACHE STORAGE FORMAT=bytes`);
    log(`CACHE BYTES SAVE START generation=${request.generation}`);
    try {
      const bytes = await blob.arrayBuffer();
      if (!isCurrentRequest(request)) { log(`CACHE BYTES SAVE STALE generation=${request.generation}`); return null; }
      if (bytes.byteLength !== blob.size) throw new Error('bytes size mismatch');
      return bytes;
    } catch (error) {
      log(`CACHE BYTES SAVE FAILED stage=arrayBuffer error=${error.name}: ${error.message}`);
      throw error;
    }
  }

  async function renderFromServer(request) {
    if (!isCurrentRequest(request)) return;
    const { title, content, hash } = request;
    renderState.status = 'rendering';
    renderState.failurePhase = 'render';
    renderState.errorMessage = '';
    renderState.activeRequestHash = hash;
    syncEditorUi();

    const result = await renderMemoVideo({ title, content, pageSeconds: request.pageSeconds });
    if (!isCurrentRequest(request)) return;

    if (!result.ok) {
      renderState.activeRequestHash = '';
      renderState.status = 'error';
      renderState.failurePhase = 'render';
      renderState.errorMessage = result.message || result.errorCode || 'render failed';
      renderState.videoUrl = '';
      renderState.preparedHash = '';
      renderState.jobId = '';
      syncEditorUi();
      return;
    }

    renderState.serverUrl = result.videoUrl || '';
    renderState.jobId = result.jobId || '';
    log(`RENDER OK ${hash} jobId=${renderState.jobId} videoUrl=${renderState.serverUrl}`);

    const response = await fetch(result.videoUrl, { cache: 'no-store' });
    if (!isCurrentRequest(request)) return;
    if (!response.ok) {
      renderState.activeRequestHash = '';
      renderState.status = 'error';
      renderState.failurePhase = 'render';
      renderState.errorMessage = `fetch(videoUrl) HTTP ${response.status}`;
      syncEditorUi();
      return;
    }

    const blob = await response.blob();
    if (!isCurrentRequest(request)) return;
    log(`BLOB RECEIVED ${hash} size=${blob.size} type=${blob.type}`);

    let saved = false;
    try {
      const bytes = await bytesForCache(blob, request);
      if (!bytes || !isCurrentRequest(request)) return;
      await videoCache.putVideo(hash, {
        bytes,
        type: blob.type || 'video/mp4',
        mimeType: blob.type || result.mimeType || 'video/mp4',
        createdAt: new Date().toISOString(),
        width: result.width,
        height: result.height,
        duration: result.duration,
        source: 'server',
        styleVersion: VIDEO_STYLE_VERSION,
      });
      if (!isCurrentRequest(request)) return;
      saved = true;
      log(`CACHE BYTES SAVE OK BYTES size=${bytes.byteLength} type=${blob.type || 'video/mp4'}`);
      log(`CACHE STORED ${hash}`);
    } catch (cacheError) {
      if (!isCurrentRequest(request)) return;
      log(`CACHE BYTES SAVE FAILED stage=conversion-or-put generation=${request.generation} error=${String(cacheError)}`);
      log(`CACHE STORE ERROR ${hash}: ${cacheError instanceof Error ? cacheError.message : String(cacheError)}`);
      // Byte conversion/put failures affect only caching; playback retains the original Blob.
      renderState.cacheWarning = 'キャッシュ保存失敗';
    }
    if (!isCurrentRequest(request)) return;

    let playbackBlob = blob;
    let source = 'direct';
    if (saved) {
      log(`CACHE BYTES POST-SAVE VERIFY START generation=${request.generation} key=${hash}`);
      try {
        // Verify the stored ArrayBuffer; getVideo constructs a fresh playback Blob.
        const cached = await videoCache.getVideo(hash);
        if (!isCurrentRequest(request)) {
          log(`CACHE BYTES POST-SAVE VERIFY STALE generation=${request.generation} stage=get`);
          return;
        }
        if (!cached || !(cached.blob instanceof Blob) || cached.blob.size <= 0) {
          throw new Error('IndexedDB から有効な Blob を再取得できませんでした');
        }
        const bytes = cached.bytes;
        if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== blob.size) throw new Error('invalid readback bytes');
        if (!isCurrentRequest(request)) {
          log(`CACHE BYTES POST-SAVE VERIFY STALE generation=${request.generation} stage=read`);
          return;
        }
        log(`CACHE BYTES POST-SAVE VERIFY OK byteLength=${bytes.byteLength} size=${cached.blob.size} type=${cached.blob.type} generation=${request.generation}`);
        playbackBlob = cached.blob;
        source = 'server';
      } catch (cacheError) {
        log(`CACHE BYTES POST-SAVE VERIFY READ FAILED stage=readback generation=${request.generation} stale=${!isCurrentRequest(request)} error=${cacheError instanceof Error ? cacheError.name + ': ' + cacheError.message : String(cacheError)}`);
        if (!isCurrentRequest(request)) return;
        log(`CACHE READBACK ERROR ${hash}: ${cacheError instanceof Error ? cacheError.message : String(cacheError)}`);
        renderState.cacheWarning = 'キャッシュ再読込失敗（保存成功）';
        // Preserve the saved record for diagnosis; prepare the original generated Blob.
      }
    }

    if (source === 'direct') log(`CACHE BYPASS ${hash}: ${renderState.cacheWarning} — 取得済みBlobを直接利用`);
    return { blob: playbackBlob, source, meta: { serverUrl: result.videoUrl, jobId: result.jobId } };
  }

  async function deleteBrokenCache(request) {
    if (!isCurrentRequest(request)) return;
    try {
      await videoCache.deleteVideo(request.hash);
      if (!isCurrentRequest(request)) return;
      log(`CACHE DELETED ${request.hash}`);
    } catch (error) {
      if (!isCurrentRequest(request)) return;
      log(`CACHE DELETE ERROR ${request.hash}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function acquire(request) {
    const { hash } = request;
    if (request.content.replace(/\r\n?/g, '\n').split('\n').filter(line => line === '--- page ---').length >= 6) {
      throw new Error('ページ数が多すぎます。手動ページは6ページまでです。');
    }
    renderState.contentHash = hash;
    renderState.activeRequestHash = hash;
    renderState.status = 'checking';
    renderState.prepareSource = '';
    renderState.failurePhase = '';
    renderState.errorMessage = '';
    syncEditorUi();

    let cached = null;
    try {
      cached = await videoCache.getVideo(hash);
      if (cached && (!(cached.blob instanceof Blob) || cached.blob.size <= 0)) {
        throw new Error('invalid cached blob');
      }
    } catch (cacheError) {
      if (!isCurrentRequest(request)) return;
      log(`CACHE GET ERROR ${hash}: ${cacheError instanceof Error ? cacheError.message : String(cacheError)}`);
      renderState.failurePhase = 'cache';
      renderState.errorMessage = cacheError instanceof Error ? cacheError.message : String(cacheError);
      cached = null;
      log(`CACHE READ FAILED / REGENERATE ${hash}`);
      await deleteBrokenCache(request);
    }

    if (!isCurrentRequest(request)) return;
    if (cached && cached.blob instanceof Blob && cached.blob.size > 0) {
      log(`CACHE HIT ${hash}`);
      log(`CACHE HIT ACCESS TOUCH=${CACHE_ACCESS_TOUCH_ENABLED ? 'metadata-only' : 'disabled'}`);
      try {
        log(`CACHE HIT FORMAT=${cached.bytes instanceof ArrayBuffer ? 'bytes' : 'blob-legacy'}`);
        if (cached.bytes instanceof ArrayBuffer) {
          log(`CACHE BYTES READ OK byteLength=${cached.bytes.byteLength}`);
          log(`CACHE BLOB REBUILT FROM BYTES size=${cached.blob.size} type=${cached.blob.type}`);
        } else {
        // Legacy Blob diagnostic only.
        log(`CACHE BLOB EARLY READ START stage=before-object-url generation=${request.generation}`);
        try {
          const bytes = await cached.blob.arrayBuffer();
          log(`CACHE BLOB EARLY READ OK generation=${request.generation} stale=${!isCurrentRequest(request)}`);
          log(`EARLY BLOB size=${cached.blob.size} type=${cached.blob.type} byteLength=${bytes.byteLength} generation=${request.generation}`);
        } catch (error) {
          log(`CACHE BLOB EARLY READ FAILED stage=before-object-url generation=${request.generation} stale=${!isCurrentRequest(request)} error=${error instanceof Error ? error.name + ': ' + error.message : String(error)}`);
          if (!isCurrentRequest(request)) return;
          log(`CACHE BLOB REFETCH START generation=${request.generation} key=${hash}`);
          try {
            const refetched = await videoCache.getVideo(hash);
            if (!isCurrentRequest(request)) {
              log(`CACHE BLOB REFETCH STALE generation=${request.generation} stage=get`);
              return;
            }
            if (!(refetched?.blob instanceof Blob) || refetched.blob.size <= 0) {
              throw new Error('refetch key missing or invalid Blob');
            }
            log(`CACHE BLOB REFETCH FOUND generation=${request.generation} sameReference=${refetched.blob === cached.blob}`);
            log(`REFETCHED BLOB size=${refetched.blob.size} type=${refetched.blob.type} sizeMatch=${refetched.blob.size === cached.blob.size} typeMatch=${refetched.blob.type === cached.blob.type} generation=${request.generation}`);
            const bytes = await refetched.blob.arrayBuffer();
            if (!isCurrentRequest(request)) {
              log(`CACHE BLOB REFETCH STALE generation=${request.generation} stage=read`);
              return;
            }
            log(`CACHE BLOB REFETCH READ OK generation=${request.generation}`);
            log(`REFETCH byteLength=${bytes.byteLength} generation=${request.generation}`);
            cached = refetched; // Use this acquired reference; never re-put or rebuild here.
          } catch (refetchError) {
            log(`CACHE BLOB REFETCH READ FAILED generation=${request.generation} stale=${!isCurrentRequest(request)} error=${refetchError instanceof Error ? refetchError.name + ': ' + refetchError.message : String(refetchError)}`);
            throw refetchError;
          }
        }
        if (!isCurrentRequest(request)) return;
        }
        if (!isCurrentRequest(request)) return;
        return { blob: cached.blob, source: 'cache', meta: { bytesFormat: cached.bytes instanceof ArrayBuffer, serverUrl: cached.serverUrl || '', jobId: cached.jobId || '' } };
      } catch (cachePrepareError) {
        if (!isCurrentRequest(request)) return;
        log(`FALLBACK TO RENDER generation=${request.generation} reason=cache-prepare-failed`);
        log(`CACHE PREPARE FAILED ${hash}: ${cachePrepareError instanceof Error ? cachePrepareError.message : String(cachePrepareError)}`);
        log(`CACHE READ FAILED / REGENERATE ${hash}`);
        await deleteBrokenCache(request);
        if (!isCurrentRequest(request)) return;
        // fall through to render
      }
    } else {
      if (!renderState.errorMessage) {
        log(`CACHE MISS ${hash}`);
      } else {
        log(`CACHE MISS ${hash} (after cache error)`);
      }
    }

    renderState.status = 'rendering';
    renderState.prepareSource = 'server';
    syncEditorUi();
    return renderFromServer(request);
  }


  return { acquire, render: renderFromServer, deleteBroken: deleteBrokenCache };
}
