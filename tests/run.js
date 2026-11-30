// End-to-end tests for CX Alpha 0.1. Drives the built dist/index.html in real Chromium.
// Run: NODE_PATH=<dir containing playwright> node tests/run.js
const pw = require('playwright');
const BROWSER = process.env.BROWSER || 'chromium', BT = pw[BROWSER];
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const HTML = path.join(__dirname, '../dist/index.html');
// CX_URL=<published url>  run against a deployed copy instead of a local one
// PREFIX=/cx-research/    serve locally under a sub-path, like GitHub project pages
// BROWSER=chromium|firefox|webkit   EXPECT_BUILD=<build id>   ALLOW_FONTS=1 lets Google Fonts load
const REMOTE = process.env.CX_URL ? process.env.CX_URL.replace(/\/?$/, '/') : null;
const LEGACY = [path.join(__dirname, '../legacy/cx-v0.9.html'), path.join(__dirname, 'fixtures/cx-v0.9.html')].find((f) => fs.existsSync(f));
const srv = REMOTE ? null : require('./serve')({ index: HTML, legacy: LEGACY, prefix: process.env.PREFIX || '/' });
const blockFonts = (p) => (process.env.ALLOW_FONTS ? Promise.resolve() : p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort()));
const skip = (name, why) => { results.push({ name, ok: true, skipped: why }); console.log('SKIP  ' + name + ' (' + why + ')'); };
const results = []; let browser, URL_;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const check = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

async function newPage(opts) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true, ...(opts || {}) });
  const p = await ctx.newPage(); p.errors = [];
  p.on('console', (m) => { if (m.type() === 'error' && !/fonts\.g|ERR_|Failed to load resource/.test(m.text())) p.errors.push(m.text()); });
  p.on('pageerror', (e) => p.errors.push('PAGEERROR ' + e.message));
  await blockFonts(p);
  await boot(p); return p;
}
const boot = async (p) => { await p.goto(URL_); await p.waitForSelector('html[data-cx-ready="1"]', { timeout: 10000 }); };
const ev = (p, fn, arg) => p.evaluate(fn, arg);
async function test(name, fn) {
  if (process.env.ONLY && !name.startsWith(process.env.ONLY)) return;
  const t0 = Date.now();
  try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT after 90s (a dialog or wait never resolved)')), 90000))]); results.push({ name, ok: true, ms: Date.now() - t0 }); console.log('PASS  ' + name); }
  catch (e) { results.push({ name, ok: false, err: e.message.split('\n')[0] }); console.log('FAIL  ' + name + '\n      ' + e.message.split('\n')[0]); }
}
const dlgOk = (p) => p.click('dialog.dlg .dlg-actions button:last-child');
const dlgFill = async (p, text) => { await p.fill('dialog.dlg input', text); await dlgOk(p); await p.waitForSelector('dialog.dlg', { state: 'detached' }); };
const win = (id) => '.win[data-app="' + id + '"]';
const openApp = (p, id) => ev(p, (i) => { CX.shell.openApp(i); }, id);
const files = (p) => ev(p, () => CX.shell.ws().all().map((e) => e.path + (e.type === 'dir' ? '/' : '')).sort());
const read = (p, f) => ev(p, (x) => CX.shell.ws().read(x), f);
const journalOk = (p) => ev(p, async () => { const r = await CX.shell.ws().verify(); return r; });
async function newFileUI(p, name) { await openApp(p, 'files'); await p.click(win('files') + ' button:has-text("New file")'); await dlgFill(p, name); }
const waitText = (p, sel, re) => p.waitForFunction(([s, r]) => new RegExp(r).test(document.querySelector(s) && document.querySelector(s).textContent), [sel, re.source], { timeout: 5000 });

function v09Fixture(tamper) {
  const GEN = '0'.repeat(64), rf = (e) => (typeof e.c === 'string' ? e.c : typeof e.content === 'string' ? e.content : '');
  const d = { fs: { '/': { t: 'd' }, '/docs': { t: 'd' }, '/docs/a.txt': { t: 'f', c: 'hello legacy' }, '/b.txt': { t: 'f', content: 'bee' } }, j: [{ n: 0, op: 'x', h: 'y' }], notes: [{ text: 'note one' }, 'note two'], settings: { theme: 'light' } };
  const st = sha(JSON.stringify({ files: Object.keys(d.fs).sort().map((k) => [k, d.fs[k].t, rf(d.fs[k])]), notes: d.notes, settings: d.settings }));
  const r = { n: 0, timestamp: '2026-01-01T00:00:00.000Z', action: 'journal.initialized', details: { a: 1 }, state: st, previousHash: GEN };
  r.hash = sha(JSON.stringify({ n: r.n, timestamp: r.timestamp, action: r.action, details: r.details, state: r.state, previousHash: r.previousHash }));
  d.cx_journal_v1 = [r];
  if (tamper) d.fs['/b.txt'].content = 'changed after journal';
  return d;
}

(async () => {
  if (REMOTE) URL_ = REMOTE; else { await new Promise((r) => srv.listen(0, '127.0.0.1', r)); URL_ = 'http://127.0.0.1:' + srv.address().port + (process.env.PREFIX || '/'); }
  console.log('Testing ' + URL_ + ' in ' + BROWSER + (LEGACY ? ' | legacy v0.9 file: ' + path.relative(path.join(__dirname, '..'), LEGACY) : ' | NO legacy file'));
  browser = await BT.launch();

  await test('1. Loads without a blank screen or console errors', async () => {
    const p = await newPage();
    check((await p.$$('.win')).length >= 2, 'default windows open');
    check(await p.textContent('#ws-name') === 'My Workspace', 'default workspace');
    await waitText(p, '#chip-journal', /Journal \d+/);
    check(p.errors.length === 0, 'console errors: ' + p.errors.join('|'));
    await p.context().close();
  });

  await test('2. Workspaces: create, switch, rename, independent data, delete with confirmation', async () => {
    const p = await newPage();
    await newFileUI(p, 'only-in-first.txt'); await p.waitForFunction(() => CX.shell.ws().exists('/only-in-first.txt'));
    await ev(p, () => CX.shell.openApp('workspaces')); await p.click(win('workspaces') + ' button:has-text("New workspace")'); await dlgFill(p, 'Second');
    await p.waitForFunction(() => document.getElementById('ws-name').textContent === 'Second');
    check(!(await files(p)).includes('/only-in-first.txt/') && !(await files(p)).includes('/only-in-first.txt'), 'workspaces are independent');
    await p.click('#ws-switch'); await p.waitForSelector(win('workspaces'));
    await p.click(win('workspaces') + ' .ws-item.current button:has-text("Rename")'); await dlgFill(p, 'Second renamed');
    await p.waitForFunction(() => document.getElementById('ws-name').textContent === 'Second renamed');
    // delete requires typing the name
    await p.click(win('workspaces') + ' .ws-item:not(.current) button:has-text("Delete")');
    check(await p.isDisabled('dialog.dlg .dlg-actions button:last-child'), 'delete disabled until name typed');
    await p.fill('dialog.dlg input', 'wrong'); check(await p.isDisabled('dialog.dlg .dlg-actions button:last-child'), 'wrong text keeps it disabled');
    await p.click('dialog.dlg .dlg-actions button:first-child'); await p.waitForSelector('dialog.dlg', { state: 'detached' });
    check((await ev(p, () => CX.store.listWorkspaces())).length === 2, 'cancel deletes nothing');
    await p.click(win('workspaces') + ' .ws-item:not(.current) button:has-text("Delete")'); await p.fill('dialog.dlg input', 'My Workspace'); await dlgOk(p);
    await p.waitForFunction(() => CX.store.listWorkspaces().then((l) => l.length === 1)).catch(() => {});
    await p.waitForTimeout(300);
    check((await ev(p, () => CX.store.listWorkspaces())).length === 1, 'deleted after confirmation');
    const orphan = await ev(p, async () => (await CX.idb.getAll('entries')).filter((e) => e.ws !== CX.shell.ws().id).length);
    check(orphan === 0, 'no orphaned entries after delete');
    await p.context().close();
  });

  await test('3 + 4. Create and edit a file; contents survive reload', async () => {
    const p = await newPage();
    await newFileUI(p, 'persist.txt');
    await p.waitForSelector(win('editor') + ' textarea:visible');
    await p.fill(win('editor') + ' textarea', 'line one\nline two ✓ unicode');
    await p.press(win('editor') + ' textarea', 'Control+s');
    await p.waitForFunction(() => CX.shell.ws().stat('/persist.txt').size > 0);
    await p.waitForTimeout(450); // layout state is saved ~0.25s after a change; file content is saved at once on Save
    await boot(p); // reload
    check(await read(p, '/persist.txt') === 'line one\nline two ✓ unicode', 'content after reload');
    check(await p.$(win('editor') + ' .tab') !== null, 'editor tab restored after reload');
    check(await p.inputValue(win('editor') + ' textarea') === 'line one\nline two ✓ unicode', 'editor shows content after reload');
    check(p.errors.length === 0, 'errors: ' + p.errors.join('|'));
    await p.context().close();
  });

  await test('5. Folder holds multiple files; rename and recursive delete; search', async () => {
    const p = await newPage();
    await openApp(p, 'files');
    await p.click(win('files') + ' button:has-text("New folder")'); await dlgFill(p, 'proj');
    await p.dblclick(win('files') + ' .row:has-text("proj")');
    for (const n of ['a.txt', 'b.txt', 'c.txt']) { await p.click(win('files') + ' button:has-text("New file")'); await dlgFill(p, n); await p.waitForFunction((x) => CX.shell.ws().exists('/proj/' + x), n); }
    await ev(p, async () => { await CX.shell.ws().writeFile('/proj/b.txt', 'needle in haystack'); });
    check((await p.$$(win('files') + ' .row')).length === 3, 'three rows in folder');
    check((await files(p)).filter((f) => f.startsWith('/proj/') && f !== '/proj/').length === 3, 'three files stored');
    const s1 = await ev(p, () => CX.shell.ws().search('needle'));
    check(s1.results.some((r) => r.path === '/proj/b.txt' && r.kind === 'content' && r.line === 1), 'content search finds line');
    check((await ev(p, () => CX.shell.ws().search('c.tx', { content: false }))).results.some((r) => r.path === '/proj/c.txt'), 'name search');
    await p.click(win('files') + ' .crumbs button:has-text("/")'); await p.click(win('files') + ' .row:has-text("proj")');
    await p.click(win('files') + ' button:has-text("Rename")'); await dlgFill(p, 'project');
    await p.waitForFunction(() => CX.shell.ws().exists('/project/b.txt'));
    check(!(await files(p)).some((f) => f.startsWith('/proj/')), 'old paths gone after folder rename');
    check(await read(p, '/project/b.txt') === 'needle in haystack', 'content preserved through rename');
    await p.click(win('files') + ' button:has-text("Delete")'); await dlgOk(p);
    await p.waitForFunction(() => !CX.shell.ws().exists('/project'));
    check(!(await files(p)).some((f) => f.startsWith('/project')), 'recursive delete');
    const bad = await ev(p, async () => { try { await CX.shell.ws().createFile('/x/y.txt', ''); return 'no error'; } catch (e) { return e.code; } });
    check(bad === 'E_NO_PARENT', 'creating under a missing folder is rejected: ' + bad);
    const dup = await ev(p, async () => { try { await CX.shell.ws().createFile('/README.md', ''); return 'no error'; } catch (e) { return e.code; } });
    check(dup === 'E_EXISTS', 'duplicate rejected');
    const evil = await ev(p, async () => { const out = []; for (const n of ['/a/../b', '/a//b', '/a/', 'rel', '/.', '/..']) { try { await CX.shell.ws().createFile(n, ''); out.push('accepted ' + n); } catch (e) { out.push(e.code); } } return out; });
    check(evil.every((x) => x.startsWith('E_')), 'invalid paths rejected: ' + evil.join(','));
    const big = await ev(p, async () => { try { await CX.shell.ws().createFile('/big.txt', 'x'.repeat(5 * 1024 * 1024 + 1)); return 'no error'; } catch (e) { return e.code; } });
    check(big === 'E_TOO_LARGE' && !(await files(p)).includes('/big.txt'), 'oversize file rejected without partial write: ' + big);
    await p.context().close();
  });

  await test('6 + 7. Snapshot create/restore; journal persists, verifies and records events', async () => {
    const p = await newPage();
    await ev(p, async () => { const w = CX.shell.ws(); await w.createDir('/d'); await w.createFile('/d/one.txt', 'v1'); await w.createFile('/two.txt', 'keep'); });
    await openApp(p, 'snapshots');
    await p.fill(win('snapshots') + ' input', 'before changes'); await p.click(win('snapshots') + ' button:has-text("Create snapshot")');
    await p.waitForSelector(win('snapshots') + ' .ws-item:has-text("before changes")');
    await ev(p, async () => { const w = CX.shell.ws(); await w.writeFile('/d/one.txt', 'v2 changed'); await w.remove('/two.txt'); await w.createFile('/new.txt', 'added later'); await w.rename('/d', '/moved'); });
    await p.click(win('snapshots') + ' .ws-item:has-text("before changes") button:has-text("Restore")'); await dlgOk(p);
    await p.waitForFunction(() => CX.shell.ws().exists('/two.txt') && !CX.shell.ws().exists('/new.txt'));
    check((await files(p)).join() === ['/README.md', '/d/', '/d/one.txt', '/two.txt'].sort().join(), 'files exactly match snapshot: ' + (await files(p)).join());
    check(await read(p, '/d/one.txt') === 'v1', 'old content restored');
    const snaps = await ev(p, () => CX.shell.ws().listSnapshots());
    check(snaps.length === 2 && snaps.some((s) => s.auto), 'automatic safety snapshot taken before restore');
    const safety = snaps.find((s) => s.auto);
    await ev(p, (id) => CX.shell.ws().restoreSnapshot(id), safety.id);
    check(await ev(p, () => CX.shell.ws().exists('/new.txt')), 'restore is undoable via safety snapshot');
    const types = (await ev(p, () => CX.shell.ws().readJournal())).map((r) => r.type);
    for (const t of ['workspace.created', 'file.created', 'folder.created', 'file.updated', 'file.deleted', 'entry.renamed', 'snapshot.created', 'snapshot.restored']) check(types.includes(t), 'journal has ' + t);
    check((await journalOk(p)).valid, 'journal verifies');
    const n = (await ev(p, () => CX.shell.ws().readJournal())).length;
    await boot(p);
    check((await ev(p, () => CX.shell.ws().readJournal())).length === n, 'journal entries persist across reload');
    check((await journalOk(p)).valid, 'journal verifies after reload');
    await waitText(p, '#chip-journal', /Journal \d+/);
    await p.context().close();
  });

  await test('7b. Journal detects tampering (edit, delete, reorder, outside change)', async () => {
    const p = await newPage();
    await ev(p, async () => { const w = CX.shell.ws(); for (let i = 0; i < 4; i++) await w.createFile('/f' + i + '.txt', 'x' + i); });
    const tamper = (fn) => ev(p, async (src) => { const f = new Function('s', 'return (' + src + ')(s)'); await CX.idb.tx('journal', 'readwrite', async (s) => { await f(s.journal); }); }, fn.toString());
    const id = await ev(p, () => CX.shell.ws().id);
    // edit data of record 2
    await ev(p, async (id) => { await CX.idb.tx('journal', 'readwrite', async (s) => { const r = await CX.idb.req(s.journal.get([id, 2])); r.data = { path: '/evil' }; s.journal.put(r); }); }, id);
    let v = await journalOk(p); check(!v.valid && v.issues.some((i) => /Record 2 data/.test(i)), 'edited data detected: ' + v.issues.join('|'));
