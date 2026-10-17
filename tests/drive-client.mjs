// Client authentication orchestration with mocked fetch; no server or Google connection.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../app/js/core/google_drive_client.js', import.meta.url), 'utf8');
const { saveVideoToDrive } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => delay === 1000 ? (queueMicrotask(callback), -1) : realTimeout(callback, delay, ...args);
const blob = new Blob([new Uint8Array([1,2,3])], {type:'video/mp4'});
const memo = { id:'memo', title:'日本語' };
try {
  const calls = [], messages = [];
  let checks = 0;
  globalThis.fetch = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, 'POST');
    if (url.endsWith('/status')) return Response.json({ok:true,connected:++checks > 1});
    if (url.endsWith('/start')) return Response.json({ok:true});
    assert.deepEqual([...new Uint8Array(await options.body.get('video').arrayBuffer())], [1,2,3]);
    assert.equal(options.body.get('memoId'), memo.id);
    assert.equal(options.body.get('title'), memo.title);
    return Response.json({ok:true,id:'file',name:'日本語.mp4'});
  };
  assert.equal((await saveVideoToDrive(blob, memo, message => messages.push(message))).id, 'file');
  assert.deepEqual(calls, ['/api/drive/status','/api/drive/auth/start','/api/drive/status','/api/drive/upload']);
  assert.ok(messages.some(message => message.includes('接続完了')));
  console.log('PASS initial auth start/poll/success/upload, exact Blob bytes and memo fields');

  let uploads = 0;
  checks = 0;
  globalThis.fetch = async url => {
    if (url.endsWith('/upload')) uploads++;
    if (url.endsWith('/start')) return Response.json({ok:true});
    return Response.json({ok:true,connected:false,authError:++checks > 1 ? 'denied' : ''});
  };
  await assert.rejects(saveVideoToDrive(blob, memo), /denied/);
  assert.equal(uploads, 0);
  console.log('PASS auth denial stops before upload');

  globalThis.fetch = async url => url.endsWith('/status') ? Response.json({ok:true,connected:true}) :
    Response.json({ok:false,errorCode:'AUTH_REQUIRED'}, {status:401});
  await assert.rejects(saveVideoToDrive(blob,memo), /再認証/);
  console.log('PASS invalid refresh token leads to reauthentication guidance');
} finally { globalThis.setTimeout = realTimeout; }
