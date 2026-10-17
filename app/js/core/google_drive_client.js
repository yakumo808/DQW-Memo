// Tokens stay on the server. This module only sends a completed MP4 Blob.
async function request(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 180000);
  try {
    const response = await fetch(path, { ...options, signal: controller.signal, credentials: 'same-origin' });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      const error = new Error(data.message || 'Drive API error');
      error.code = data.errorCode;
      throw error;
    }
    return data;
  } finally { clearTimeout(timeout); }
}

export async function saveVideoToDrive(blob, memo, setStatus = () => {}) {
  let status = await request('/api/drive/status', { method: 'POST' });
  if (!status.connected) {
    setStatus('Google Driveへの接続が必要です。自宅PCのブラウザで認証してください');
    await request('/api/drive/auth/start', { method: 'POST' });
    const deadline = Date.now() + 210000;
    do {
      await new Promise(resolve => setTimeout(resolve, 1000));
      status = await request('/api/drive/status', { method: 'POST' });
      if (status.authError) throw new Error(status.authError);
      if (status.connected) break;
    } while (Date.now() < deadline);
    if (!status.connected) throw new Error('Google認証が完了しませんでした。再試行してください');
    setStatus('Google Drive 接続完了');
  }
  const body = new FormData();
  body.append('memoId', String(memo.id));
  body.append('title', memo.title || '');
  body.append('video', blob, 'memo.mp4');
  setStatus('Google Driveへ保存中...');
  try {
    return await request('/api/drive/upload', { method: 'POST', body });
  } catch (error) {
    if (error.code === 'AUTH_REQUIRED') throw new Error('Google Driveの再認証が必要です。保存を再試行してください');
    throw error;
  }
}
