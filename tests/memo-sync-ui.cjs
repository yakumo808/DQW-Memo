// Real Chrome with isolated storage; every Drive API response is mocked by this static server.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const puppeteer = require('puppeteer-core');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dqw-memo-sync-ui-'));
let file = null, revision = 0, offline = false, saves = 0;
const api = (url, body) => {
  if (offline) return [502, { ok: false, errorCode: 'DRIVE_FAILED', message: '接続できません' }];
  if (url === '/api/drive/status') return [200, { ok: true, connected: true }];
  if (url === '/api/drive/memos/load') return [200, file ? { ok: true, exists: true, ...file } : { ok: true, exists: false }];
  if (url !== '/api/drive/memos/save') return [404, { ok: false }];
  saves++;
  if (body.baseUpdatedAt !== (file ? file.updatedAt : null)) return [409, { ok: false, errorCode: 'MEMOS_CONFLICT', message: 'conflict' }];
  file = { version: 1, updatedAt: new Date(Date.UTC(2026, 11, 27) + ++revision).toISOString(), memos: body.memos, deleted: body.deleted };
  return [200, { ok: true, updatedAt: file.updatedAt }];
};
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) {
    let text = '';
    req.on('data', chunk => { text += chunk; }).on('end', () => {
      const [status, data] = api(req.url, text && JSON.parse(text));
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    });
    return;
  }
  const name = path.resolve(root, '.' + (req.url === '/' ? '/index.html' : req.url.split('?')[0]));
  if (!name.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(name, (err, data) => {
    if (err) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.mp4': 'video/mp4' })[path.extname(name)] || 'application/octet-stream');
    res.end(data);
  });
});
let browser;
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const errors = [];
  const device = async () => {
    const page = await (await browser.createBrowserContext()).newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    return page;
  };
  const status = (page, state) => page.waitForFunction(s => document.querySelector('#sync-status')?.dataset.state === s, { timeout: 8000, polling: 50 }, state);
  const titles = page => page.$$eval('.memo-title', a => a.map(e => e.textContent).sort());
  const write = async (page, title) => {
    await page.click('#btn-new'); await page.type('#memo-title', title); await page.click('#btn-save');
  };

  const a = await device();
  await status(a, 'pending');
  await write(a, 'PCのメモ');
  await write(a, '消すメモ');
  await new Promise(r => setTimeout(r, 2600));
  assert.equal(saves, 0);
  await a.click('#btn-sync');
  await status(a, 'synced');
  assert.match(await a.$eval('#sync-status', e => e.textContent), /^Drive同期済み \d{1,2}:\d{2}$/);
  assert.equal(file.memos.length, 2);
  console.log('PASS first upload happens only from the sync button');

  const b = await device();
  await status(b, 'synced');
  assert.deepEqual(await titles(b), ['PCのメモ', '消すメモ'].sort());
  await b.evaluate(() => [...document.querySelectorAll('.memo-front')].find(e => e.textContent.includes('消すメモ')).focus());
  await b.keyboard.press('ArrowLeft');
  await new Promise(r => setTimeout(r, 200)); // Slide animation uncovers the button.
  await b.click('.delete-open .memo-delete');
  await status(b, 'pending');
  await status(b, 'synced');
  assert.equal(file.deleted.length, 1);
  await write(a, 'Aの追記');
  await status(a, 'synced');
  assert.deepEqual(await titles(a), ['Aの追記', 'PCのメモ'].sort());
  assert.deepEqual(file.memos.map(m => m.title).sort(), ['Aの追記', 'PCのメモ'].sort());
  console.log('PASS second device receives memos; deletion propagates through a 409 merge without revival');

  // A memo deleted elsewhere while open here must keep the typed text.
  await b.click('#btn-sync'); await status(b, 'synced');
  await b.evaluate(() => [...document.querySelectorAll('.memo-front')].find(e => e.textContent.includes('Aの追記')).click());
  await b.evaluate(() => {
    const id = JSON.parse(localStorage.dqw_memo_data).find(m => m.title === 'Aの追記').id;
    localStorage.dqw_memo_data = JSON.stringify(JSON.parse(localStorage.dqw_memo_data).filter(m => m.id !== id));
  });
  await b.type('#memo-content', '編集中の入力');
  await b.click('#btn-save');
  assert.ok(await b.evaluate(() => JSON.parse(localStorage.dqw_memo_data).some(m => m.content === '編集中の入力')));

  offline = true;
  await write(b, 'オフライン');
  await status(b, 'error');
  assert.ok((await titles(b)).includes('オフライン'));
  for (const width of [320, 390, 1280]) {
    await b.setViewport({ width, height: 844 });
    assert.ok(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await b.screenshot({ path: path.join(out, `sync-${width}.png`) });
  }
  offline = false;
  await b.click('#btn-sync');
  await status(b, 'synced');
  assert.ok(file.memos.some(m => m.title === 'オフライン'));
  assert.deepEqual(errors, []);
  console.log('PASS typed text kept, offline save kept and recovered, widths; screenshots', out);
})().catch(e => { console.error(e); process.exitCode = 1; })
  .finally(async () => { if (browser) await browser.close(); server.close(); });
