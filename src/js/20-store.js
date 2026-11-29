'use strict';
// Storage engine. All durable state lives in IndexedDB. Every change goes through commit():
//   1. stage an intent record, 2. build the change in memory, 3. apply entries + blobs + journal + workspace head
//   in ONE IndexedDB transaction, 4. read back and verify, 5. update the in-memory cache.
// Nothing outside IndexedDB takes part in a write, so no cross-storage atomicity is assumed.
CX.store = (function () {
  const { CxError, sha256, canon, randomId, byteLength, validPath, validName, parentOf, nameOf, joinPath } = CX.util;
  const idb = CX.idb, bus = CX.bus;
  const MAX_FILE = 5 * 1024 * 1024;
  const SETTINGS_DEFAULT = { theme: 'system', fontSize: 14, wordWrap: true };
  const caches = new Map();
  let recovery = { discarded: [], at: null };

  // ---- write serialisation (across tabs when Web Locks exist) ----
  let chain = Promise.resolve();
  const localQueue = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };
  let locksBroken = false;
  const withLock = (fn) => {
    if (!(navigator.locks && navigator.locks.request) || locksBroken) return localQueue(fn);
    let started = false;
    return navigator.locks.request('cx-write', () => { started = true; return localQueue(fn); })
      .catch((e) => { if (!started && e && e.name === 'SecurityError') { locksBroken = true; return localQueue(fn); } throw e; });   // opaque-origin frames refuse locks
  };

  // ---- other tabs: tell them when something changed so they reload from storage ----
  const tabId = randomId('tab_');
  const chan = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('cx-alpha') : null;
  const tell = (m) => { if (chan) try { chan.postMessage({ ...m, tab: tabId }); } catch (_) { /* tab closing */ } };

  // ---- state root and journal records ----
  async function stateRootOf(entries) {
    const lines = [];
    for (const e of entries.values()) if (e.path !== '/') lines.push(e.path + '\t' + e.type + '\t' + (e.hash || ''));
    lines.sort();
    return sha256(lines.join('\n'));
  }
  async function buildRecord(prev, seq, ev, stateRoot) {
    const data = ev.data || {};
    const rec = { spec: 'cx.log/0.1', seq, ts: new Date().toISOString(), type: ev.type, subject: ev.subject == null ? null : ev.subject, dataHash: await sha256(canon(data)), data, stateRoot, prev };
    const { data: _d, ...rest } = rec;
    rec.hash = await sha256(canon(rest));
    return rec;
  }
  async function verifyRecords(recs, currentRoot) {
    const issues = [];
    let prev = CX.ZERO;
    for (let i = 0; i < recs.length; i++) {
      const { ws: _w, data, hash, ...rest } = recs[i];
      if (recs[i].seq !== i) issues.push('Sequence gap at position ' + i + ' (found ' + recs[i].seq + ').');
      if (recs[i].prev !== prev) issues.push('Chain link broken at record ' + recs[i].seq + '.');
      if (data !== undefined && (await sha256(canon(data))) !== recs[i].dataHash) issues.push('Record ' + recs[i].seq + ' data does not match its recorded hash.');
      if ((await sha256(canon(rest))) !== hash) issues.push('Record ' + recs[i].seq + ' hash does not match its content.');
      prev = hash;
    }
    const last = recs[recs.length - 1];
    if (last && currentRoot && last.stateRoot !== currentRoot) issues.push('Workspace contents do not match the last journal record. They were changed outside CX or are damaged.');
    return { valid: issues.length === 0, count: recs.length, issues, head: last ? last.hash : CX.ZERO };
  }

  // Reads the stored content for each hash key and re-hashes it. Missing = no stored content; corrupt = content that no longer matches its hash.
  async function blobState(hashes) {
    const got = await idb.tx('blobs', 'readonly', (s) => Promise.all(hashes.map((x) => idb.req(s.blobs.get(x)))));
    const missing = new Set(), corrupt = new Set();
    for (let i = 0; i < hashes.length; i++) {
      if (got[i] === undefined) missing.add(hashes[i]);
      else if ((await sha256(got[i].content)) !== hashes[i]) corrupt.add(hashes[i]);
    }
    return { missing, corrupt };
  }

  // ---- integrity anchors (Alpha 2) ----
  // 1. The workspace record anchors what storage should hold: the contents root, the journal head and its hash.
  // 2. A second anchor record (meta store, key 'anchor:<workspace id>') is written in the SAME transaction as every commit,
  //    so it can only differ from the workspace record if something changed one of them outside CX.
  // 3. A mirror in localStorage (outside IndexedDB) is written after each verified commit. It can only be BEHIND storage
  //    (a crash between the two writes); if it is AHEAD, storage was rolled back (for example restored from an older backup).
  // Loading compares all of these with what storage actually contains. Checks only read.
  const anchorKey = (id) => 'anchor:' + id;
  const mirrorKey = (id) => 'cx.anchor.' + id;
  const mirrorRead = (id) => { try { const v = localStorage.getItem(mirrorKey(id)); return v ? JSON.parse(v) : null; } catch (_) { return null; } };
  const mirrorWrite = (id, a) => { try { localStorage.setItem(mirrorKey(id), JSON.stringify(a)); } catch (_) { /* storage unavailable: the mirror is optional */ } };
  const mirrorClear = (id) => { try { localStorage.removeItem(mirrorKey(id)); } catch (_) { /* nothing to clear */ } };
  const INTEGRITY_MSG = 'The stored contents of this workspace do not match its integrity record. Changes are blocked so a damaged state is not recorded as valid. You can still read your files and export them as a salvage package; run Verify in the Journal app for details.';
  const integrityError = (issues) => new CxError('E_INTEGRITY', INTEGRITY_MSG, { issues });
  function integrityIssues(rec, root, head, tail, anchor, mirror) {
    const out = [];
    if (typeof rec.stateRoot !== 'string') out.push('The workspace record has no contents anchor.');
    else if (rec.stateRoot !== root) out.push('The stored files do not match the workspace record\u2019s contents anchor.');
    if (!Number.isInteger(rec.headSeq)) out.push('The workspace record has no valid journal head.');
    else if (rec.headSeq >= 0) {
      if (!head) out.push('The journal record at the workspace head (' + rec.headSeq + ') is missing.');
      else if (head.hash !== rec.headHash) out.push('The journal record at the workspace head does not match the recorded head hash.');
    }
    if (tail > 0) out.push(tail + ' journal record(s) exist beyond the recorded workspace head.');
    if (anchor && (anchor.seq !== rec.headSeq || anchor.hash !== rec.headHash || anchor.root !== rec.stateRoot)) {
      out.push(anchor.seq > rec.headSeq ? 'The workspace record is older than its integrity anchor (possible rollback).' : 'The workspace record does not match its integrity anchor.');
    }
    if (mirror && Number.isInteger(mirror.seq) && Number.isInteger(rec.headSeq)) {
      if (mirror.seq > rec.headSeq) out.push('This browser last recorded journal #' + mirror.seq + ' for this workspace, but storage now holds only #' + rec.headSeq + ' (possible rollback or restored backup).');
      else if (mirror.seq === rec.headSeq && mirror.hash !== rec.headHash) out.push('The workspace head differs from the one this browser last recorded.');
    }
    return out;
  }
  // ---- loading ----
  async function load(id) {
    const res = await idb.tx(['workspaces', 'entries', 'journal', 'meta'], 'readonly', async (s) => {
      const rec = await idb.req(s.workspaces.get(id));
      if (!rec) return null;
      const ents = await idb.req(s.entries.index('ws').getAll(id));
      const ok = Number.isInteger(rec.headSeq);
      const head = ok && rec.headSeq >= 0 ? await idb.req(s.journal.get([id, rec.headSeq])) : undefined;
      const tail = ok ? await idb.req(s.journal.count(IDBKeyRange.bound([id, rec.headSeq + 1], [id, Number.MAX_SAFE_INTEGER]))) : 0;
      const anchor = await idb.req(s.meta.get(anchorKey(id)));
      return { rec, ents, head, tail, anchor };
    });
    if (!res) throw new CxError('E_NOT_FOUND', 'Workspace not found.');
    const w = { rec: res.rec, entries: new Map(res.ents.map((e) => [e.path, e])) };
    w.root = await stateRootOf(w.entries);
    const issues = integrityIssues(res.rec, w.root, res.head, res.tail, res.anchor, mirrorRead(id));
    w.integrity = { ok: issues.length === 0, issues };
    caches.set(id, w);
    return w;
  }
  async function ensureFresh(id) {
    const db = await idb.get('workspaces', id);
    if (!db) { caches.delete(id); throw new CxError('E_NOT_FOUND', 'Workspace no longer exists.'); }
    const w = caches.get(id);
    if (!w || w.rec.headHash !== db.headHash || w.rec.headSeq !== db.headSeq || w.root !== db.stateRoot) return load(id);   // any disagreement: trust storage, not the cache
    w.rec = db;
    return w;
  }

  // ---- the commit pipeline ----
  async function commit(id, build, opts) {
    opts = opts || {};
    return withLock(async () => {
      bus.emit('store:busy');
      try { return await commitInner(id, build, opts); }
      catch (e) { const err = idb.wrap(e); bus.emit('store:error', err); throw err; }
      finally { bus.emit('store:idle'); }
    });
  }
  async function commitInner(id, build, opts) {
    const w = opts.create ? null : await ensureFresh(id);
    if (w && w.integrity && !w.integrity.ok) {   // fail closed: never extend the journal over a state that disagrees with its anchor
      throw integrityError(w.integrity.issues);
    }
    const plan = await build(w);
    if (plan.noop) return { records: [], root: w ? w.rec.stateRoot : null, result: plan.result };
    const entries = new Map(w ? w.entries : []);
    const dels = plan.dels || [], puts = plan.puts || [];
    for (const p of dels) entries.delete(p);
    for (const e of puts) entries.set(e.path, e);
    const rootBefore = w ? w.rec.stateRoot : null;
    const rootAfter = await stateRootOf(entries);
    if (plan.expectRoot && plan.expectRoot !== rootAfter) throw new CxError('E_VERIFY', 'The resulting contents do not match the expected state. Nothing was changed.');
    const prefix = plan.journalPrefix || [];
    let seq = prefix.length ? prefix[prefix.length - 1].seq + 1 : (w ? w.rec.headSeq + 1 : 0);
    let prev = prefix.length ? prefix[prefix.length - 1].hash : (w ? w.rec.headHash : CX.ZERO);
    const records = [];
    for (const ev of plan.events || []) {
      const rec = await buildRecord(prev, seq, ev, ev.before ? rootBefore : rootAfter);
      records.push(rec); prev = rec.hash; seq++;
    }
    if (!records.length && !prefix.length) throw new CxError('E_INTERNAL', 'A change must record at least one journal event.');
    const head = records.length ? records[records.length - 1] : prefix[prefix.length - 1];
    const now = Date.now();
    const intent = { id: randomId('int_'), ws: id, type: (plan.events && plan.events[0] && plan.events[0].type) || 'unknown', created: new Date(now).toISOString(), state: 'pending' };
    await idb.put('intents', intent);                                     // stage
    let next;
    try {
      next = await idb.tx(['workspaces', 'entries', 'blobs', 'snapshots', 'journal', 'intents', 'meta'], 'readwrite', async (s) => {
        const cur = await idb.req(s.workspaces.get(id));
        if (opts.create) { if (cur) throw new CxError('E_EXISTS', 'Workspace id already exists.'); }
        else {
          if (!cur) throw new CxError('E_NOT_FOUND', 'Workspace no longer exists.');
          if (cur.headHash !== w.rec.headHash) throw new CxError('E_CONFLICT', 'This workspace changed in another tab. Reload and try again.');
          // Cheap per-write checks inside the write transaction itself (the cache may be older than storage):
          const anc = await idb.req(s.meta.get(anchorKey(id)));
          if (anc && (anc.seq !== cur.headSeq || anc.hash !== cur.headHash || anc.root !== cur.stateRoot)) throw integrityError(['The workspace record does not match its integrity anchor.']);
          for (const pth of new Set([...dels, ...puts.map((e) => e.path)])) {   // entries this change touches must still be what the cache says
            const was = w.entries.get(pth); if (!was) continue;
            const got = await idb.req(s.entries.get([id, pth]));
            if (!got || got.hash !== was.hash || got.type !== was.type) throw integrityError(['A stored entry (' + pth + ') changed outside CX.']);
          }
          if ((await idb.req(s.entries.index('ws').count(id))) !== w.entries.size) throw integrityError(['The number of stored entries differs from what CX last saw.']);
          // Every stored entry must still be what the cache says, not only the ones this change touches. The fields compared are exactly
          // the ones the contents root is built from (path, type, hash). Synchronous on purpose: hashing here would let the transaction auto-commit.
          for (const got of await idb.req(s.entries.index('ws').getAll(id))) {
            const was = w.entries.get(got.path);
            if (!was || was.type !== got.type || (was.hash || '') !== (got.hash || '')) throw integrityError(['A stored entry (' + got.path + ') changed outside CX.']);
          }
        }
        for (const b of plan.blobs || []) s.blobs.put(b);
        for (const p of dels) s.entries.delete([id, p]);
        for (const e of puts) s.entries.put(e);
        for (const sn of plan.snapshotPuts || []) s.snapshots.put(sn);
        for (const sid of plan.snapshotDels || []) s.snapshots.delete([id, sid]);
        for (const r of prefix) s.journal.put({ ws: id, ...r });
        for (const r of records) s.journal.put({ ws: id, ...r });
        const base = opts.create ? plan.ws : { ...cur, ...(plan.wsPatch || {}) };
        const n = { ...base, headSeq: head.seq, headHash: head.hash, stateRoot: rootAfter, updatedAt: now };
        s.workspaces.put(n);
        s.meta.put({ key: anchorKey(id), ws: id, seq: head.seq, hash: head.hash, root: rootAfter, v: 1 });   // atomic with the commit
        s.intents.delete(intent.id);
        return n;
      });
    } catch (e) {
      try { await idb.del('intents', intent.id); } catch (_) { /* recovery handles leftovers */ }
      if (e && e.code === 'E_INTEGRITY') caches.delete(id);   // next access reloads from storage and the gate decides
      throw e;
    }
    const problems = await idb.tx(['workspaces', 'journal', 'entries', 'blobs'], 'readonly', async (s) => {   // verify
      const out = [];
      const rec = await idb.req(s.workspaces.get(id));
      if (!rec || rec.headHash !== head.hash) out.push('workspace head mismatch');
      const last = await idb.req(s.journal.get([id, head.seq]));
      if (!last || last.hash !== head.hash) out.push('journal head missing');
      for (const e of puts) {
        const got = await idb.req(s.entries.get([id, e.path]));
        if (!got || got.hash !== e.hash) out.push('entry mismatch ' + e.path);
        if (e.type === 'file' && (await idb.req(s.blobs.getKey(e.hash))) === undefined) out.push('content missing ' + e.path);
      }
      return out;
    });
    if (problems.length) { caches.delete(id); throw new CxError('E_VERIFY', 'Write verification failed: ' + problems.slice(0, 3).join('; ')); }
    mirrorWrite(id, { seq: head.seq, hash: head.hash, root: rootAfter });
    caches.set(id, { rec: next, entries, root: rootAfter, integrity: { ok: true, issues: [] } });
    bus.emit('ws:changed', { id, types: (plan.events || []).map((e) => e.type), paths: [...puts.map((e) => e.path), ...dels] });
    tell({ type: 'changed', id });
    return { records, root: rootAfter, result: plan.result };
  }

  // ---- entries ----
  async function makeEntry(ws, path, type, content, ctime, mtime, rev) {
    const base = { ws, path, type, name: nameOf(path), parent: parentOf(path), ctime, mtime, rev };
    if (type === 'dir') return { entry: { ...base, hash: null, size: 0 }, blob: null };
    if (typeof content !== 'string') throw new CxError('E_TYPE', 'File content must be text.');
    const size = byteLength(content);
    if (size > MAX_FILE) throw new CxError('E_TOO_LARGE', 'File is larger than the 5 MiB Alpha 0.1 limit.');
    const hash = await sha256(content);
    return { entry: { ...base, hash, size }, blob: { hash, content, size } };
  }
  function descendants(w, path) {
    const pre = path === '/' ? '/' : path + '/';
    return [...w.entries.values()].filter((e) => e.path !== '/' && (e.path === path || e.path.startsWith(pre)));
  }
  const checkPath = (p) => { if (!validPath(p) || p === '/') throw new CxError('E_PATH', 'Invalid path: ' + p); };
  const checkWsName = (n) => { n = String(n == null ? '' : n).trim(); if (!n || n.length > 80) throw new CxError('E_NAME', 'Workspace names must be 1 to 80 characters.'); return n; };

  function normSettings(s) {
    const o = { ...SETTINGS_DEFAULT };
    if (s && typeof s === 'object') {
      if (['system', 'dark', 'light'].includes(s.theme)) o.theme = s.theme;
      if (Number.isInteger(s.fontSize) && s.fontSize >= 10 && s.fontSize <= 28) o.fontSize = s.fontSize;
      if (typeof s.wordWrap === 'boolean') o.wordWrap = s.wordWrap;
    }
    return o;
  }

  class WS {
    constructor(id) { this.id = id; }
    get w() { const w = caches.get(this.id); if (!w) throw new CxError('E_STALE', 'Workspace is not loaded.'); return w; }
    get name() { return this.w.rec.name; }
    get settings() { return normSettings(this.w.rec.settings); }
    get ui() { return this.w.rec.ui || null; }
    get rec() { return this.w.rec; }
    get integrity() { return this.w.integrity; }
    stat(p) { return this.w.entries.get(p) || null; }
    exists(p) { return this.w.entries.has(p); }
    list(dir) {
      return [...this.w.entries.values()].filter((e) => e.path !== '/' && e.parent === dir)
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
    }
    all() { return [...this.w.entries.values()].filter((e) => e.path !== '/'); }
    async read(p) {
      const e = this.stat(p);
      if (!e || e.type !== 'file') throw new CxError('E_NOT_FOUND', 'File not found: ' + p);
      const b = await idb.get('blobs', e.hash);
      if (!b) throw new CxError('E_CORRUPT', 'The content of ' + p + ' is missing from storage. Restore a snapshot or import a backup.');
      if ((await sha256(b.content)) !== e.hash) throw new CxError('E_CORRUPT', 'The content of ' + p + ' fails its integrity check.');
      return b.content;
    }
    _create(path, type, content) {
      checkPath(path);
      return commit(this.id, async (w) => {
        if (w.entries.has(path)) throw new CxError('E_EXISTS', '“' + path + '” already exists.');
        const par = w.entries.get(parentOf(path));
        if (!par || par.type !== 'dir') throw new CxError('E_NO_PARENT', 'The parent folder does not exist.');
        const now = Date.now();
        const m = await makeEntry(this.id, path, type, content, now, now, 1);
        return { puts: [m.entry], blobs: m.blob ? [m.blob] : [], result: m.entry,
          events: [{ type: type === 'dir' ? 'folder.created' : 'file.created', subject: path, data: type === 'dir' ? { path } : { path, size: m.entry.size, hash: m.entry.hash } }] };
      }).then((r) => r.result);
    }
    createFile(path, content) { return this._create(path, 'file', content == null ? '' : content); }
    createDir(path) { return this._create(path, 'dir'); }
    writeFile(path, content, o) {
      checkPath(path);
      return commit(this.id, async (w) => {
        const cur = w.entries.get(path);
        if (!cur || cur.type !== 'file') throw new CxError('E_NOT_FOUND', 'File not found: ' + path);
        if (o && o.expectRev !== undefined && o.expectRev !== cur.rev) throw new CxError('E_CONFLICT', path + ' changed since you opened it.');
        const m = await makeEntry(this.id, path, 'file', content, cur.ctime, Date.now(), cur.rev + 1);
        if (m.entry.hash === cur.hash) return { noop: true, result: cur, events: [], puts: [] };
        return { puts: [m.entry], blobs: [m.blob], result: m.entry,
          events: [{ type: o && o.type ? o.type : 'file.updated', subject: path, data: { path, size: m.entry.size, hash: m.entry.hash, rev: m.entry.rev, ...(o && o.data ? o.data : {}) } }] };
      }).then((r) => r.result);
    }
    rename(from, to) {
      checkPath(from); checkPath(to);
      return commit(this.id, async (w) => {
        if (!w.entries.has(from)) throw new CxError('E_NOT_FOUND', 'Not found: ' + from);
        if (w.entries.has(to)) throw new CxError('E_EXISTS', '“' + to + '” already exists.');
        if (to.startsWith(from + '/')) throw new CxError('E_PATH', 'A folder cannot be moved into itself.');
        const par = w.entries.get(parentOf(to));
        if (!par || par.type !== 'dir') throw new CxError('E_NO_PARENT', 'The destination folder does not exist.');
        const subtree = descendants(w, from), now = Date.now();
        const puts = subtree.map((e) => {
          const np = to + e.path.slice(from.length);
          return { ...e, path: np, name: nameOf(np), parent: parentOf(np), rev: e.path === from ? e.rev + 1 : e.rev, mtime: e.path === from ? now : e.mtime };
        });
        return { puts, dels: subtree.map((e) => e.path), result: puts[0], events: [{ type: 'entry.renamed', subject: to, data: { from, to, entries: subtree.length } }] };
      }).then((r) => r.result);
    }
    remove(path, o) {
      checkPath(path);
      return commit(this.id, async (w) => {
        const e = w.entries.get(path);
        if (!e) throw new CxError('E_NOT_FOUND', 'Not found: ' + path);
        const sub = descendants(w, path);
        if (e.type === 'dir' && sub.length > 1 && !(o && o.recursive)) throw new CxError('E_NOT_EMPTY', 'The folder is not empty.');
        return { dels: sub.map((x) => x.path), result: sub.length,
          events: [{ type: e.type === 'dir' ? 'folder.deleted' : 'file.deleted', subject: path, data: { path, entries: sub.length } }] };
      }).then(async (r) => { gcBlobs().catch(() => {}); return r.result; });
    }
    async search(q, o) {
      o = { names: true, content: true, caseSensitive: false, limit: 200, ...(o || {}) };
      const needle = o.caseSensitive ? q : q.toLowerCase();
      const norm = (s) => (o.caseSensitive ? s : s.toLowerCase());
      const out = [], files = this.all().filter((e) => e.type === 'file');
      let searched = 0;
      for (const e of this.all()) if (o.names && norm(e.path).includes(needle)) out.push({ path: e.path, type: e.type, kind: 'name' });
      if (o.content) {
        const targets = files.filter((e) => e.size <= 1024 * 1024);
        for (let i = 0; i < targets.length && out.length < o.limit; i += 50) {
          const batch = targets.slice(i, i + 50);
          const blobs = await idb.tx('blobs', 'readonly', async (s) => Promise.all(batch.map((e) => idb.req(s.blobs.get(e.hash)))));
          batch.forEach((e, k) => {
            searched++;
            const b = blobs[k]; if (!b) return;
            const lines = b.content.split('\n');
            for (let ln = 0; ln < lines.length && out.length < o.limit; ln++) {
              if (norm(lines[ln]).includes(needle)) { out.push({ path: e.path, type: 'file', kind: 'content', line: ln + 1, text: lines[ln].trim().slice(0, 160) }); break; }
            }
          });
        }
      }
      return { results: out.slice(0, o.limit), searched, truncated: out.length >= o.limit };
    }

    // ---- snapshots ----
    _snapshotOf(w, note, auto) {
      const ents = [...w.entries.values()].filter((e) => e.path !== '/').map((e) => ({ path: e.path, type: e.type, hash: e.hash, size: e.size, ctime: e.ctime, mtime: e.mtime, rev: e.rev }));
      const files = ents.filter((e) => e.type === 'file');
      return { id: randomId('snap_'), ws: this.id, created: Date.now(), note: note || '', auto: !!auto, root: w.rec.stateRoot, journalSeq: w.rec.headSeq,
        files: files.length, dirs: ents.length - files.length, bytes: files.reduce((a, e) => a + e.size, 0), entries: ents };
    }
    createSnapshot(note, o) {
      return commit(this.id, async (w) => {
        const sn = this._snapshotOf(w, String(note || '').slice(0, 200), o && o.auto);
        return { snapshotPuts: [sn], result: sn, events: [{ type: 'snapshot.created', subject: sn.id, data: { id: sn.id, note: sn.note, auto: sn.auto, files: sn.files, dirs: sn.dirs, bytes: sn.bytes, root: sn.root } }] };
      }).then((r) => r.result);
    }
    async listSnapshots() {
      const all = await idb.tx('snapshots', 'readonly', (s) => idb.req(s.snapshots.index('ws').getAll(this.id)));
      return all.sort((a, b) => b.created - a.created);
    }
    restoreSnapshot(snapId) {
      return commit(this.id, async (w) => {
        const sn = await idb.get('snapshots', [this.id, snapId]);
        if (!sn || sn.ws !== this.id) throw new CxError('E_NOT_FOUND', 'Snapshot not found.');
        const hashes = [...new Set(sn.entries.filter((e) => e.type === 'file').map((e) => e.hash))];
        const present = await idb.tx('blobs', 'readonly', (s) => Promise.all(hashes.map((x) => idb.req(s.blobs.getKey(x)))));
        const missing = hashes.filter((x, i) => present[i] === undefined);
        if (missing.length) throw new CxError('E_CORRUPT', 'This snapshot cannot be restored: ' + missing.length + ' stored file version(s) are missing. Nothing was changed.');
        const bad = await this._snapshotIssues(await this.readJournal(), [sn]);
        if (bad.length) throw new CxError('E_CORRUPT', 'This snapshot fails its integrity check, so it was not restored. ' + bad[0] + ' Nothing was changed.');
        const pre = this._snapshotOf(w, 'Automatic snapshot before restoring ' + new Date(sn.created).toLocaleString(), true);
        const keep = new Set(sn.entries.map((e) => e.path));
        const dels = [...w.entries.keys()].filter((p) => p !== '/' && !keep.has(p));
        const puts = sn.entries.map((e) => ({ ws: this.id, path: e.path, type: e.type, name: nameOf(e.path), parent: parentOf(e.path), hash: e.hash, size: e.size, ctime: e.ctime, mtime: e.mtime, rev: e.rev }));
        return { puts, dels, snapshotPuts: [pre], expectRoot: sn.root, result: { restored: sn.id, safety: pre.id },
          events: [{ type: 'snapshot.created', subject: pre.id, before: true, data: { id: pre.id, note: pre.note, auto: true, files: pre.files, dirs: pre.dirs, bytes: pre.bytes, root: pre.root } },
            { type: 'snapshot.restored', subject: sn.id, data: { id: sn.id, safetySnapshot: pre.id, root: sn.root, entries: sn.entries.length } }] };
      }).then((r) => r.result);
    }
    deleteSnapshot(snapId) {
      return commit(this.id, async () => ({ snapshotDels: [snapId], events: [{ type: 'snapshot.deleted', subject: snapId, data: { id: snapId } }] }))
        .then(() => { gcBlobs().catch(() => {}); });
    }

    // Snapshot integrity: contents match the recorded root, every stored file version exists, and the journal has a record
    // binding this snapshot id to the same root.
    async _snapshotIssues(recs, snaps) {
      const bound = new Map();
      recs.forEach((r) => { if ((r.type === 'snapshot.created' || r.type === 'snapshot.salvaged') && r.data && typeof r.data.id === 'string') bound.set(r.data.id, r.data.root); });
      const all = [...new Set(snaps.flatMap((sn) => sn.entries.filter((e) => e.type === 'file').map((e) => e.hash)))];
      const bs = await blobState(all);
      const have = new Set(all.filter((x) => !bs.missing.has(x)));
      const out = [];
      for (const sn of snaps) {
        const tag = 'Snapshot ' + String(sn.id).slice(0, 10);
        if (sn.ws !== this.id) out.push(tag + ' belongs to a different workspace.');
        if ((await stateRootOf(new Map(sn.entries.map((e) => [e.path, e])))) !== sn.root) out.push(tag + ' contents do not match its recorded state.');
        if (!bound.has(sn.id)) out.push(tag + ' has no creation record in the journal.');
        else if (bound.get(sn.id) !== sn.root) out.push(tag + ' does not match the state recorded for it in the journal.');
        const gone = new Set(sn.entries.filter((e) => e.type === 'file' && !have.has(e.hash)).map((e) => e.hash)).size;
        if (gone) out.push(tag + ' is missing ' + gone + ' stored file version(s).');
        const bad = new Set(sn.entries.filter((e) => e.type === 'file' && bs.corrupt.has(e.hash)).map((e) => e.hash)).size;
        if (bad) out.push(tag + ' has ' + bad + ' stored file version(s) that fail their integrity check.');
      }
      return out;
    }

    // ---- journal ----
    async readJournal(limit) {
      const all = await idb.tx('journal', 'readonly', (s) => idb.req(s.journal.getAll(IDBKeyRange.bound([this.id, 0], [this.id, Number.MAX_SAFE_INTEGER]))));
      return limit ? all.slice(-limit) : all;
    }
    async verify() {
      const recs = await this.readJournal();
      const w = await load(this.id);   // always re-read from storage: a verification must not trust the cache
      const r = await verifyRecords(recs, await stateRootOf(w.entries));
      for (const m of w.integrity.issues) { r.valid = false; r.issues.push(m); }   // anchor checks (Alpha 2)
      for (const m of await this._snapshotIssues(recs, await this.listSnapshots())) { r.valid = false; r.issues.push(m); }   // snapshot checks (Alpha 2)
      // contents check: every referenced blob exists
      const hashes = [...new Set([...w.entries.values()].filter((e) => e.type === 'file').map((e) => e.hash))];
      const bs = await blobState(hashes);
      if (bs.missing.size) { r.valid = false; r.issues.push(bs.missing.size + ' file version(s) are missing from storage.'); }
      if (bs.corrupt.size) { r.valid = false; r.issues.push(bs.corrupt.size + ' file version(s) fail their integrity check (the stored content no longer matches its hash).'); }
      return r;
    }

    // ---- workspace metadata ----
    updateSettings(patch) {
      return commit(this.id, async (w) => {
        const next = normSettings({ ...w.rec.settings, ...patch });
        const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(normSettings(w.rec.settings)[k]));
        if (!changed.length) return { noop: true, result: normSettings(w.rec.settings) };
        return { wsPatch: { settings: next }, result: next, events: [{ type: 'settings.updated', subject: 'settings', data: { changed, values: Object.fromEntries(changed.map((k) => [k, next[k]])) } }] };
      }).then((r) => r.result);
    }
    rename_(name) {
      const nn = checkWsName(name);
      return commit(this.id, async (w) => ({ wsPatch: { name: nn }, result: nn, events: [{ type: 'workspace.renamed', subject: this.id, data: { from: w.rec.name, to: nn } }] })).then((r) => r.result);
    }
    saveUi(ui) {
      return idb.tx('workspaces', 'readwrite', async (s) => {
        const cur = await idb.req(s.workspaces.get(this.id));
        if (cur) { cur.ui = ui; s.workspaces.put(cur); const c = caches.get(this.id); if (c && c.rec.headHash === cur.headHash) c.rec = cur; }   // only while the cache is still current
      });
    }
    // opts.salvage: tolerate missing stored content and drop what cannot be exported, instead of stopping.
    // A workspace that fails its integrity checks is always exported this way, and the result says so.
    async exportData(opts) {
      const w = await ensureFresh(this.id);
      const asked = !!(opts && opts.salvage) || !w.integrity.ok;
      const snaps = await this.listSnapshots();
      const journal = (await this.readJournal()).map(({ ws: _w, ...r }) => r);
      const hashes = new Set();
      const entries = [...w.entries.values()].filter((e) => e.path !== '/').map((e) => { if (e.hash) hashes.add(e.hash); return { path: e.path, type: e.type, hash: e.hash, size: e.size, ctime: e.ctime, mtime: e.mtime, rev: e.rev }; });
      const snapshots = snaps.map((s) => { s.entries.forEach((e) => { if (e.hash) hashes.add(e.hash); }); const { ws: _w, ...rest } = s; return rest; });
      const list = [...hashes];
      const got = await idb.tx('blobs', 'readonly', (s) => Promise.all(list.map((x) => idb.req(s.blobs.get(x)))));
      const blobs = {};
      const lost = new Set();
      const damaged = new Set();   // stored content that is missing, or no longer matches its hash
      for (let i = 0; i < list.length; i++) if (!got[i] || (await sha256(got[i].content)) !== list[i]) damaged.add(list[i]);
      const salvage = asked || damaged.size > 0;   // a normal export of damaged content would produce a package that cannot be imported
      for (let i = 0; i < list.length; i++) { if (damaged.has(list[i])) lost.add(list[i]); else blobs[list[i]] = got[i].content; }
      let salv = null;
      if (salvage) {
        const droppedFiles = entries.filter((e) => e.type === 'file' && lost.has(e.hash)).map((e) => e.path);
        const keepEntries = entries.filter((e) => !(e.type === 'file' && lost.has(e.hash)));
        const keepSnaps = [], droppedSnaps = [];
        for (const sn of snapshots) {
          const whole = sn.entries.every((e) => e.type !== 'file' || !lost.has(e.hash));
          const sound = whole && (await stateRootOf(new Map(sn.entries.map((e) => [e.path, e])))) === sn.root;
          (sound ? keepSnaps : droppedSnaps).push(sound ? sn : sn.id);
        }
        entries.length = 0; for (const e of keepEntries) entries.push(e);
        snapshots.length = 0; for (const sn of keepSnaps) snapshots.push(sn);
        salv = { reason: w.integrity.ok && !damaged.size ? 'requested' : 'integrity', issues: w.integrity.issues.slice(0, 20).concat(damaged.size ? [damaged.size + ' stored file version(s) are missing or fail their integrity check.'] : []), original: { head: { seq: w.rec.headSeq, hash: w.rec.headHash }, root: w.rec.stateRoot },
          dropped: { files: droppedFiles.slice(0, 200), snapshots: droppedSnaps.slice(0, 200) } };
      }
      return { name: w.rec.name, id: w.rec.id, createdAt: w.rec.createdAt, settings: normSettings(w.rec.settings), entries, blobs, snapshots, journal, head: { seq: w.rec.headSeq, hash: w.rec.headHash }, root: w.rec.stateRoot, salvage: salv };
    }
  }

  // ---- registry level ----
  const STARTER = '# Welcome to CX Alpha 0.1\n\nThis workspace lives in your browser (IndexedDB). Nothing is sent anywhere.\n\n- Files, folders, snapshots and a hash-linked journal are real and persistent.\n- Remote computing, sync between devices and cryptographic signing are NOT implemented yet.\n- Export a workspace from the Workspaces app to keep a backup.\n';
  async function createWorkspace(name, o) {
    const nm = checkWsName(name), id = randomId('ws_'), now = Date.now();
    await commit(id, async () => {
      const root = { ws: id, path: '/', type: 'dir', name: '/', parent: null, hash: null, size: 0, ctime: now, mtime: now, rev: 1 };
      const puts = [root], blobs = [], events = [{ type: 'workspace.created', subject: id, data: { name: nm } }];
      if (!o || o.starter !== false) {
        const m = await makeEntry(id, '/README.md', 'file', STARTER, now, now, 1);
        puts.push(m.entry); blobs.push(m.blob);
        events.push({ type: 'file.created', subject: '/README.md', data: { path: '/README.md', size: m.entry.size, hash: m.entry.hash } });
      }
      return { puts, blobs, events, ws: { id, name: nm, createdAt: now, updatedAt: now, settings: { ...SETTINGS_DEFAULT }, ui: null, schema: 1, headSeq: -1, headHash: CX.ZERO, stateRoot: null } };
    }, { create: true });
    return open(id);
  }
  // Creates a new workspace from prepared data (package import, v0.9 migration). Never overwrites anything.
  async function importWorkspace(spec) {
    const id = randomId('ws_'), now = Date.now();
    await commit(id, async () => {
      const blobs = [], puts = [{ ws: id, path: '/', type: 'dir', name: '/', parent: null, hash: null, size: 0, ctime: now, mtime: now, rev: 1 }];
      const have = new Set();
      for (const [hash, content] of Object.entries(spec.blobs || {})) { blobs.push({ hash, content, size: byteLength(content) }); have.add(hash); }
      for (const e of spec.entries) {
        let hash = e.hash, size = e.size;
        if (e.type === 'file' && typeof e.content === 'string') {
          hash = await sha256(e.content); size = byteLength(e.content);
          if (!have.has(hash)) { have.add(hash); blobs.push({ hash, content: e.content, size }); }
        }
        puts.push({ ws: id, path: e.path, type: e.type, name: nameOf(e.path), parent: parentOf(e.path), hash: e.type === 'file' ? hash : null, size: e.type === 'file' ? size : 0,
          ctime: e.ctime || now, mtime: e.mtime || now, rev: e.rev || 1 });
      }
      const snapshotPuts = (spec.snapshots || []).map((s) => ({ ...s, ws: id }));
      return { puts, blobs, snapshotPuts, journalPrefix: spec.journalPrefix || [], events: spec.events,
        ws: { id, name: checkWsName(spec.name), createdAt: spec.createdAt || now, updatedAt: now, settings: normSettings(spec.settings), ui: null, schema: 1, headSeq: -1, headHash: CX.ZERO, stateRoot: null } };
    }, { create: true });
    return open(id);
  }
  if (chan) chan.onmessage = async (e) => {
    const m = e.data; if (!m || m.tab === tabId) return;
    try {
      if (m.type === 'changed') { await ensureFresh(m.id); bus.emit('ws:changed', { id: m.id, types: ['external'], paths: [], external: true }); }
      else if (m.type === 'deleted') { caches.delete(m.id); bus.emit('ws:deleted', { id: m.id, external: true }); }
    } catch (err) { if (err && err.code === 'E_NOT_FOUND') { caches.delete(m.id); bus.emit('ws:deleted', { id: m.id, external: true }); } else console.warn('cross-tab refresh failed', err); }
  };
  async function open(id) { await ensureFresh(id); return new WS(id); }
  async function listWorkspaces() { return (await idb.getAll('workspaces')).sort((a, b) => a.createdAt - b.createdAt); }
  async function getActive() { const m = await idb.get('meta', 'active'); return m ? m.value : null; }
  const setActive = (id) => idb.put('meta', { key: 'active', value: id });
  async function deleteWorkspace(id) {
    await withLock(() => idb.tx(['workspaces', 'entries', 'snapshots', 'journal', 'intents', 'meta'], 'readwrite', async (s) => {
      s.workspaces.delete(id);
      s.meta.delete(anchorKey(id));
      const ek = await idb.req(s.entries.index('ws').getAllKeys(id)); ek.forEach((k) => s.entries.delete(k));
      const sk = await idb.req(s.snapshots.index('ws').getAllKeys(id)); sk.forEach((k) => s.snapshots.delete(k));
      s.journal.delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      const ik = await idb.req(s.intents.getAll()); ik.filter((i) => i.ws === id).forEach((i) => s.intents.delete(i.id));
    }));
    caches.delete(id);
    mirrorClear(id);
    tell({ type: 'deleted', id });
    await gcBlobs().catch(() => {});
    bus.emit('ws:deleted', { id });
  }
  // Removes stored file versions that no entry or snapshot refers to.
  function gcBlobs() {
    return withLock(() => idb.tx(['entries', 'snapshots', 'blobs'], 'readwrite', async (s) => {
      const used = new Set();
      (await idb.req(s.entries.getAll())).forEach((e) => { if (e.hash) used.add(e.hash); });
      (await idb.req(s.snapshots.getAll())).forEach((sn) => sn.entries.forEach((e) => { if (e.hash) used.add(e.hash); }));
      const keys = await idb.req(s.blobs.getAllKeys());
      let n = 0;
      keys.forEach((k) => { if (!used.has(k)) { s.blobs.delete(k); n++; } });
      return n;
    }));
  }
  async function stats() {
    const out = { workspaces: [], blobCount: 0, blobBytes: 0 };
    await idb.tx(['workspaces', 'entries', 'snapshots', 'journal', 'blobs'], 'readonly', async (s) => {
      for (const w of await idb.req(s.workspaces.getAll())) {
        const ents = await idb.req(s.entries.index('ws').getAll(w.id));
        const snaps = await idb.req(s.snapshots.index('ws').getAll(w.id));
        const files = ents.filter((e) => e.type === 'file');
        out.workspaces.push({ id: w.id, name: w.name, files: files.length, dirs: ents.length - 1 - files.length, bytes: files.reduce((a, e) => a + e.size, 0), snapshots: snaps.length, journal: w.headSeq + 1 });
      }
      await new Promise((res, rej) => { const c = s.blobs.openCursor(); c.onsuccess = () => { const cur = c.result; if (!cur) return res(); out.blobCount++; out.blobBytes += cur.value.size || 0; cur.continue(); }; c.onerror = () => rej(c.error); });
    });
    let est = null; try { est = await navigator.storage.estimate(); } catch (_) { /* unsupported */ }
    let persisted = null; try { persisted = await navigator.storage.persisted(); } catch (_) { /* unsupported */ }
    return { ...out, usage: est ? est.usage : null, quota: est ? est.quota : null, persisted };
  }
  // Interrupted writes: the apply step is one atomic transaction, so a leftover intent means the change did not happen.
  async function init() {
    await idb.open();
    const left = await idb.getAll('intents');
    recovery = { discarded: [], at: left.length ? new Date().toISOString() : null };
    for (const it of left) {
      await idb.del('intents', it.id);
      recovery.discarded.push({ id: it.id, ws: it.ws, type: it.type, created: it.created });
      const exists = await idb.get('workspaces', it.ws);
      if (exists) await commit(it.ws, async () => ({ events: [{ type: 'recovery.intent-discarded', subject: it.id, data: { intent: it.id, interrupted: it.type, note: 'The interrupted change was not applied.' } }] })).catch(() => {});
    }
    return recovery;
  }
  return { init, createWorkspace, importWorkspace, open, listWorkspaces, getActive, setActive, deleteWorkspace, gcBlobs, stats, verifyRecords, stateRootOf, normSettings,
    recovery: () => recovery, MAX_FILE, SETTINGS_DEFAULT, _commit: commit };
})();
