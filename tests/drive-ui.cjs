// Real Chrome, IndexedDB, ffmpeg; Drive HTTP calls mocked in-page. No Google login.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');
const port = 18812, origin = `http://127.0.0.1:${port}`;
const jobs = fs.mkdtempSync(path.join(os.tmpdir(), 'dqw-drive-ui-'));
const server = spawn(process.env.PYTHON_PATH || 'python', ['-B', path.resolve(__dirname, '../server/render_server.py'),
  '--host', '127.0.0.1', '--port', String(port)], { env: { ...process.env, LOCALAPPDATA: jobs }, windowsHide: true });
let browser, serverLog = '';
server.stderr.on('data', data => { serverLog += data; });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  for (let i = 0; ; i++) {
    if (server.exitCode !== null || i > 60) throw new Error(serverLog);
    try { if ((await fetch(origin)).ok) break; } catch (_) {}
    await pause(100);
  }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: false, defaultViewport: { width: 1100, height: 900 } });
  console.log(await browser.version());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(30000);
  await page.goto(origin);
  await page.click('#btn-new');
  await page.evaluate(async () => {
    const { VideoPipController } = await import('/app/js/core/video_pip.js');
    const { VideoCache } = await import('/app/js/core/video_cache.js');
    window.probe = { renders: 0, prepares: 0, creates: 0, revokes: 0, uploads: [], mode: '', statuses: 0, auths: 0 };
    const p = probe, prepare = VideoPipController.prototype.prepare;
    VideoPipController.prototype.prepare = function (...args) { p.prepares++; return prepare.apply(this, args); };
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = function (...args) { p.creates++; return create.apply(this, args); };
    URL.revokeObjectURL = function (...args) { p.revokes++; return revoke.apply(this, args); };
    const original = fetch;
    window.fetch = async function (url, options) {
      if (url === '/api/render') p.renders++;
      if (url === '/api/drive/status') {
        p.statuses++;
        if (p.mode === 'setup') return new Response(JSON.stringify({ok:true,connected:false}));
        return new Response(JSON.stringify({ok:true,connected:true}));
      }
      if (url === '/api/drive/auth/start') {
        p.auths++;
        return new Response(JSON.stringify({ok:false,errorCode:'SETUP_REQUIRED',message:'Google設定が必要です'}), {status:503});
      }
      if (url === '/api/drive/upload') {
        const body = options.body, blob = body.get('video'), id = body.get('memoId');
        const saved = JSON.parse(localStorage.getItem('dqw_memo_data')).find(m => m.id === id);
        if (!saved || saved.title !== body.get('title')) throw new Error('local save must precede upload');
        const key = JSON.stringify(['pages-v2', saved.title, saved.content, saved.pageSeconds]);
        const record = await new VideoCache().getVideo(key);
        const a = new Uint8Array(await blob.arrayBuffer());
        if (record) {
          const b = new Uint8Array(record.bytes);
          if (a.length !== b.length || a.some((v,i) => v !== b[i])) throw new Error('upload bytes differ from cache');
        }
        p.uploads.push({ id, title: saved.title, content: saved.content, seconds: saved.pageSeconds, size: a.length });
        if (p.mode === 'hold') await new Promise(resolve => p.release = resolve);
        if (p.mode === 'fail') return new Response(JSON.stringify({ok:false,message:'injected upload failure'}),{status:502});
        return new Response(JSON.stringify({ok:true,id:'mock-video',name:saved.title+'.mp4',webViewLink:'https://drive.google.com/file/d/mock/view'}));
      }
      return original.apply(this, arguments);
    };
  });
  await page.type('#memo-title', '攻略');
  await page.type('#memo-content', '先頭\n--- page ---\n次ページ');
  await page.select('#page-seconds', '2');
  const save = async () => {
    await page.click('#btn-drive');
    await page.waitForFunction(() => !document.querySelector('#btn-drive').disabled);
    assert.match(await page.$eval('#drive-status', e => e.textContent), /Google Driveへ保存しました/);
  };
  await save();
  let counts = await page.evaluate(() => ({renders:probe.renders,prepares:probe.prepares,creates:probe.creates,revokes:probe.revokes,upload:probe.uploads[0]}));
  assert.deepEqual([counts.renders,counts.prepares,counts.creates,counts.revokes], [1,0,0,0]);
  assert.equal(counts.upload.seconds, 2);
  await save();
  assert.equal(await page.evaluate(() => probe.renders), 1);
  assert.equal(await page.evaluate(() => probe.uploads[0].id === probe.uploads[1].id), true);
  await page.setViewport({width:390,height:900});
  await page.screenshot({path:path.join(jobs,'drive-success-mobile.png'),fullPage:true});
  await page.setViewport({width:1100,height:900});
  console.log('PASS Drive MISS/HIT, bytes equality, local save first, no PiP/video/URL operations');

  await page.click('#btn-pip');
  await page.waitForFunction(() => document.querySelector('#btn-pip').textContent === 'PiPで表示');
  await page.click('#btn-pip');
  await page.waitForFunction(() => !!document.pictureInPictureElement);
  const before = await page.evaluate(() => ({prepares:probe.prepares,creates:probe.creates,revokes:probe.revokes,src:document.querySelector('#pip-video').src}));
  await save();
  assert.deepEqual(await page.evaluate(() => ({prepares:probe.prepares,creates:probe.creates,revokes:probe.revokes,src:document.querySelector('#pip-video').src})), before);
  assert.equal(await page.evaluate(() => !!document.pictureInPictureElement), true);
  await page.evaluate(() => { probe.mode='fail'; });
  await page.click('#btn-drive');
  await page.waitForFunction(() => !document.querySelector('#btn-drive').disabled);
  assert.match(await page.$eval('#drive-status', e => e.textContent), /保存に失敗/);
  assert.equal(await page.evaluate(() => !!document.pictureInPictureElement), true);
  assert.deepEqual(await page.evaluate(() => ({prepares:probe.prepares,creates:probe.creates,revokes:probe.revokes,src:document.querySelector('#pip-video').src})), before);
  console.log('PASS real active PiP survives Drive success/failure without preparing/waiting/revoking');

  await page.evaluate(() => { probe.mode='hold'; });
  await page.click('#btn-drive');
  await page.waitForFunction(() => !!probe.release);
  const uploads = await page.evaluate(() => probe.uploads.length);
  await page.evaluate(() => document.querySelector('#btn-drive').click());
  assert.equal(await page.evaluate(() => probe.uploads.length), uploads);
  await page.type('#memo-content', '\n後から編集');
  await page.evaluate(() => probe.release());
  await page.waitForFunction(() => !document.querySelector('#btn-drive').disabled);
  assert.match(await page.$eval('#memo-content', e => e.value), /後から編集/);
  assert.doesNotMatch(await page.evaluate(() => JSON.parse(localStorage.getItem('dqw_memo_data'))[0].content), /後から編集/);
  console.log('PASS double-click prevention and immutable saved snapshot during later editing');

  await page.evaluate(() => { probe.mode='setup'; });
  await page.click('#btn-drive');
  await page.waitForFunction(() => !document.querySelector('#btn-drive').disabled);
  assert.match(await page.$eval('#drive-status', e => e.textContent), /Google設定が必要/);
  assert.equal(await page.evaluate(() => probe.auths), 1);
  // Local persistence failure must stop before even checking Drive status.
  const statuses = await page.evaluate(() => {
    Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); };
    return probe.statuses;
  });
  await page.click('#btn-drive');
  await page.waitForFunction(() => !document.querySelector('#btn-drive').disabled);
  assert.equal(await page.evaluate(() => probe.statuses), statuses);
  assert.deepEqual(errors, []);
  for (const width of [320,390,1280]) {
    await page.setViewport({width,height:900});
    await page.evaluate(() => { document.querySelector('#drive-status').textContent = 'Google Driveへ保存しました\n' + 'A'.repeat(180) + '.mp4'; });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  const screenshot = path.join(jobs,'drive-ui.png');
  await page.screenshot({path:screenshot,fullPage:true});
  console.log('PASS missing Google setup, local save failure, mobile widths; screenshot', screenshot);
})().catch(error => { console.error(error, serverLog); process.exitCode=1; })
  .finally(async () => { if(browser) await browser.close(); server.kill(); });
