'use strict';
/* Refresh from Immich, inside the Family Gallery app (Node built-ins only).
   Talks to Immich read-only (GET, plus one read-only search POST), updates
   manifest.json + gallery/data.js + gallery/people.js, and can optionally
   download new or missing originals. An original already on the drive is never
   overwritten, moved or deleted; nothing is added twice (Immich id + checksum).
   Routes (all under /api/refresh/, same-origin only):
     GET  available  GET status  POST test  POST start  POST confirm  POST cancel */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const {Readable} = require('stream'), {pipeline} = require('stream/promises');

const VERSION = '1.1';
const OPTIONS = {   // key: [group, default]
  info: ['info', true], people: ['info', true], pictures: ['info', true], albums: ['info', true], tags: ['info', true],
  new: ['media', false], missing: ['media', false], full: ['media', true], thumbs: ['info', true], verify: ['media', false],
};
const WIN_BAD = /[<>:"/\\|?*\x00-\x1f]/g;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const human = n => { n = +n || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return i ? n.toFixed(1) + ' ' + u[i] : n + ' B'; };
const exists = p => { try { fs.accessSync(p); return true; } catch (e) { return false; } };
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch (e) { return d; } };
function writeAtomic(p, data) { fs.mkdirSync(path.dirname(p), {recursive: true}); fs.writeFileSync(p + '.tmp', data); fs.renameSync(p + '.tmp', p); }
function sha1b64(p) { return new Promise((res, rej) => { const h = crypto.createHash('sha1'); fs.createReadStream(p).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest('base64'))); }); }
/* ---- image inspection by content (magic bytes + header), never by file extension ---- */
const fsp = fs.promises;
async function existsA(p) { try { await fsp.access(p); return true; } catch (e) { return false; } }
async function readSlices(p, n) {          // first n bytes, last 64 bytes, size
  let fh; try { fh = await fsp.open(p, 'r'); const st = await fh.stat(); const head = Buffer.alloc(Math.min(n, st.size)); await fh.read(head, 0, head.length, 0);
    const tl = Math.min(64, st.size), tail = Buffer.alloc(tl); await fh.read(tail, 0, tl, st.size - tl); return {head, tail, size: st.size}; }
  catch (e) { return null; } finally { if (fh) await fh.close().catch(() => {}); }
}
/* Formats a browser (Chromium) can draw. Returns {type, w, h} or null. */
function imgHeader(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {                       // JPEG: walk markers to the frame header
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]; if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return {type: 'jpeg', h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7)};
      i += 2 + len;
    }
    return {type: 'jpeg', w: 0, h: 0};
  }
  if (b.toString('hex', 0, 8) === '89504e470d0a1a0a') return {type: 'png', w: b.readUInt32BE(16), h: b.readUInt32BE(20)};
  if (b.toString('latin1', 0, 4) === 'GIF8') return {type: 'gif', w: b.readUInt16LE(6), h: b.readUInt16LE(8)};
  if (b.toString('latin1', 0, 2) === 'BM' && b.length >= 26) return {type: 'bmp', w: Math.abs(b.readInt32LE(18)), h: Math.abs(b.readInt32LE(22))};
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    if (b.length < 30) return {type: 'webp', w: 0, h: 0};
    const c = b.toString('latin1', 12, 16);
    if (c === 'VP8X') return {type: 'webp', w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3)};
    if (c === 'VP8 ') return {type: 'webp', w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff};
    if (c === 'VP8L') { const v = b.readUInt32LE(21); return {type: 'webp', w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff)}; }
    return {type: 'webp', w: 0, h: 0};
  }
  const brand = b.toString('latin1', 4, 12);                                        // AVIF (HEIC is NOT drawable by Chromium)
  if (brand === 'ftypavif' || brand === 'ftypavis') return {type: 'avif', w: 0, h: 0};
  return null;
}
/* Is the file a complete image a browser can draw? {ok, w, h, why} */
async function inspectImg(p) {
  const r = await readSlices(p, 65536);
  if (!r) return {ok: false, why: 'missing'};
  if (!r.size) return {ok: false, why: 'broken'};
  const h = imgHeader(r.head);
  if (!h) return {ok: false, why: 'broken'};                                       // e.g. TIFF/HEIC/RAW bytes or an error page
  if (h.type === 'jpeg' && !r.tail.includes(Buffer.from([0xff, 0xd9]))) return {ok: false, why: 'broken', w: h.w, h: h.h};   // cut off
  return {ok: true, w: h.w, h: h.h, type: h.type};
}
const extOf = a => (String(a.path || a.file || '').match(/\.([a-z0-9]+)$/i) || [, '?'])[1].toUpperCase();
const safeName = s => (String(s).replace(WIN_BAD, '_').trim().replace(/[. ]+$/, '')) || '_';

class ApiError extends Error { constructor(code, msg) { super(`HTTP ${code}: ${msg}`); this.code = code; } }

class Immich {
  constructor(server, key) { let b = String(server || '').trim().replace(/\/+$/, ''); if (!/\/api$/.test(b)) b += '/api'; this.base = b; this.key = key; }
  url(p, params) { return this.base + p + (params ? '?' + new URLSearchParams(params) : ''); }
  async json(p, params, body, tries = 3) {
    let last;
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetch(this.url(p, params), {method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(60000),
          headers: Object.assign({'x-api-key': this.key, Accept: 'application/json'}, body ? {'Content-Type': 'application/json'} : {}),
          body: body ? JSON.stringify(body) : undefined});
        if (r.ok) { const t = await r.text(); return t ? JSON.parse(t) : null; }
        const t = (await r.text().catch(() => '')).slice(0, 200);
        if (r.status < 500 && r.status !== 429) throw new ApiError(r.status, t || r.statusText);
        last = new ApiError(r.status, t || r.statusText);
      } catch (e) { if (e instanceof ApiError) throw e; last = e; }
      await sleep(1500 * (i + 1));
    }
    throw last;
  }
  /* download into partFile (resumes with Range); never touches anything else */
  async download(p, partFile, params, tries = 4, onBytes) {
    let last;
    fs.mkdirSync(path.dirname(partFile), {recursive: true});
    for (let i = 0; i < tries; i++) {
      const have = exists(partFile) ? fs.statSync(partFile).size : 0;
      try {
        const h = {'x-api-key': this.key, Accept: '*/*'}; if (have) h.Range = `bytes=${have}-`;
        const r = await fetch(this.url(p, params), {headers: h, signal: AbortSignal.timeout(30 * 60000)});
        if (r.status === 416) { fs.unlinkSync(partFile); last = new ApiError(416, 'range'); continue; }
        if (!r.ok) { if (r.status < 500 && r.status !== 429 && r.status !== 408) throw new ApiError(r.status, r.statusText); last = new ApiError(r.status, r.statusText); await sleep(3000 * (i + 1)); continue; }
        const append = have && r.status === 206;
        const src = Readable.fromWeb(r.body); if (onBytes) src.on('data', d => onBytes(d.length));
        await pipeline(src, fs.createWriteStream(partFile, {flags: append ? 'a' : 'w'}));
        if (!fs.statSync(partFile).size) throw new Error('empty response');
        return {size: fs.statSync(partFile).size, ctype: r.headers.get('content-type') || ''};
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (e && e.code === 'ENOSPC') throw new Error('The gallery drive is full.');
        last = e; await sleep(Math.min(15000, 3000 * (i + 1)));
      }
    }
    throw last;
  }
}

async function pool(items, n, fn, onDone) {
  let i = 0, done = 0;
  const run = async () => { while (i < items.length) { const x = items[i++]; try { await fn(x); } finally { done++; if (onDone) onDone(done, items.length); } } };
  await Promise.all(Array.from({length: Math.max(1, Math.min(n, items.length))}, run));
}

async function pagedPeople(api) {
  const out = []; let page = 1;
  for (;;) {
    const r = await api.json('/people', {withHidden: 'true', page, size: 1000});
    const items = Array.isArray(r) ? r : (r && r.people) || [];
    out.push(...items);
    if (Array.isArray(r) || !r.hasNextPage || !items.length) return out;
    page++;
  }
}

async function albumAssetIds(api, album) {   // old servers list assets in the album; newer ones need a search
  const full = await api.json(`/albums/${album.id}`);
  if (Array.isArray(full.assets) && (full.assets.length || !full.assetCount)) return {ids: full.assets.map(a => a.id), full};
  const ids = []; let page = 1, cursor = null;
  for (;;) {
    const body = {albumIds: [album.id], size: 1000, withDeleted: false}; if (cursor) body.cursor = cursor; else body.page = page;
    const a = ((await api.json('/search/metadata', null, body)) || {}).assets || {};
    for (const x of a.items || []) ids.push(x.id);
    if (a.nextCursor) cursor = a.nextCursor; else if (a.nextPage) page = +a.nextPage; else return {ids, full};
  }
}

const FACE_KEYS = ['id', 'boundingBoxX1', 'boundingBoxY1', 'boundingBoxX2', 'boundingBoxY2', 'imageWidth', 'imageHeight', 'sourceType'];
const faceSlim = f => { const o = {}; for (const k of FACE_KEYS) if (f[k] != null) o[k] = f[k]; return o; };
const personSlim = (p, faces) => Object.assign({id: p.id, name: p.name || '', birthDate: p.birthDate || null, isHidden: !!p.isHidden}, faces ? {faces} : {});
function peopleFromFaces(list, hidden) {
  const by = new Map(), un = [];
  for (const f of list || []) {
    const per = f.person || null, pid = per && per.id;
    if (per && (per.isHidden || hidden.has(pid))) continue;
    if (!per || !per.name) { const u = faceSlim(f); if (pid) u.personId = pid; un.push(u); continue; }
    if (!by.has(pid)) by.set(pid, personSlim(per, []));
    by.get(pid).faces.push(faceSlim(f));
  }
  return [[...by.values()], un];
}
function peopleFromAsset(d, hidden) {
  const ppl = [], un = [];
  for (const p of d.people || []) {
    if (p.isHidden || hidden.has(p.id)) continue;
    const fl = (p.faces || []).map(faceSlim);
    if (p.name) ppl.push(personSlim(p, fl)); else fl.forEach(f => { f.personId = p.id; un.push(f); });
  }
  for (const f of d.unassignedFaces || []) un.push(faceSlim(f));
  return [ppl, un];
}
const tagList = d => (d.tags || []).map(t => t && typeof t === 'object' ? {name: t.name, value: t.value || t.name} : {name: String(t), value: String(t)}).filter(t => t.name);
const takenOf = d => d.localDateTime || (d.exifInfo || {}).dateTimeOriginal || d.fileCreatedAt;

function render(tpl, prefix, album, taken, fname) {
  if (tpl.includes('{album}') && !album) return null;
  const y = taken.length >= 7 ? taken.slice(0, 4) : 'unknown', m = taken.length >= 7 ? taken.slice(5, 7) : '00';
  return tpl.replace('{prefix}', prefix).replace('{album}', safeName(album)).split('{yyyy}').join(y).replace('{mm}', m).replace('{file}', safeName(fname));
}
function inferTemplate(assets, details, albumOf) {
  const cands = {'{prefix}{album}/{file}': 0, '{prefix}{yyyy}/{yyyy}-{mm}/{file}': 0, '{prefix}{yyyy}/{mm}/{file}': 0,
    '{prefix}{yyyy}-{mm}/{file}': 0, '{prefix}{yyyy}/{file}': 0, '{prefix}{file}': 0};
  const prefixes = {}; let checked = 0;
  for (const a of assets) {
    const d = details.get(a.id), p = String(a.path || '').replace(/\\/g, '/');
    if (!d || !p) continue; checked++;
    const fname = p.split('/').pop(), t = String(takenOf(d) || '');
    for (const tpl in cands) for (const pre of ['library/', '']) {
      const v = render(tpl, pre, albumOf.get(a.id) || '', t, fname);
      if (v && v.toLowerCase() === p.toLowerCase()) { cands[tpl]++; prefixes[pre] = (prefixes[pre] || 0) + 1; }
    }
  }
  const best = Object.keys(cands).sort((x, y) => cands[y] - cands[x])[0];
  if (checked && cands[best] >= Math.max(1, checked * 0.5)) {
    const pre = Object.keys(prefixes).sort((x, y) => prefixes[y] - prefixes[x])[0] || 'library/';
    return {tpl: best, prefix: pre, hits: cands[best], checked};
  }
  return {tpl: null, prefix: 'library/', hits: 0, checked};
}
function freePath(root, rel, taken) {
  rel = rel.replace(/\\/g, '/');
  const dot = rel.lastIndexOf('.'), slash = rel.lastIndexOf('/');
  const stem = dot > slash ? rel.slice(0, dot) : rel, ext = dot > slash ? rel.slice(dot) : '';
  let n = 1, c = rel;
  while (exists(path.join(root, c)) || exists(path.join(root, c + '.part')) || taken.has(c.toLowerCase())) { n++; c = `${stem} (${n})${ext}`; }
  return c;
}

function readManifest(root) {
  const mp = path.join(root, 'manifest.json'), dj = path.join(root, 'gallery', 'data.js');
  if (exists(mp)) { const m = readJSON(mp, null); if (m && Array.isArray(m.assets)) return {mf: m, from: 'manifest.json'}; }
  if (exists(dj)) {
    const s = fs.readFileSync(dj, 'utf8'), i = s.indexOf('=', s.indexOf('window.MANIFEST'));
    const m = JSON.parse(s.slice(i + 1).trim().replace(/;\s*$/, ''));
    if (m && Array.isArray(m.assets)) return {mf: m, from: 'gallery/data.js'};
  }
  return null;
}

async function writeDataJs(mf, root, known) {
  // known: Map "id|folder" -> relative path or null, from this run's checks (saves re-reading thousands of files)
  const copy = JSON.parse(JSON.stringify(mf));
  const ok = async rel => !!rel && (await inspectImg(path.join(root, rel))).ok;
  const find = async (folder, id) => { for (const e of ['.webp', '.jpg']) { const r = `gallery/${folder}/${id}${e}`; if (await ok(r)) return r; } return null; };
  await pool(copy.assets, 16, async a => {
    for (const [k, f] of [['thumbnail', 'thumbs'], ['preview', 'preview']]) {
      const kk = a.id + '|' + f;
      const v = known && known.has(kk) ? known.get(kk) : (await ok(a[k]) ? a[k] : await find(f, a.id));
      if (v) a[k] = v; else delete a[k];
    }
    if (a.full && !(known && known.has(a.id + '|full') ? known.get(a.id + '|full') : await ok(a.full))) delete a.full;
  });
  const body = JSON.stringify(copy).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  writeAtomic(path.join(root, 'gallery', 'data.js'), `/* generated ${new Date().toISOString()} by the app's Refresh from Immich - do not edit */\nwindow.MANIFEST = ${body};\n`);
}
function writePeopleJs(mf, root) {
  const byName = {}, faces = {};
  for (const p of mf.people || []) if (p.thumbnail && p.id && !byName[p.name]) byName[p.name] = {id: p.id, thumb: p.thumbnail};
  const row = (name, pid, f) => ({name, pid, x1: f.boundingBoxX1, y1: f.boundingBoxY1, x2: f.boundingBoxX2, y2: f.boundingBoxY2, w: f.imageWidth, h: f.imageHeight});
  for (const a of mf.assets) {
    const rows = [];
    for (const p of a.people || []) for (const f of (p && p.faces) || []) rows.push(row(p.name || '', p.id || '', f));
    for (const f of a.unassignedFaces || []) rows.push(row('', f.personId || '', f));
    if (rows.length) faces[a.id] = rows;
  }
  const body = JSON.stringify({byName, faces}).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  writeAtomic(path.join(root, 'gallery', 'people.js'), `/* generated ${new Date().toISOString()} by the app's Refresh from Immich - do not edit */\nwindow.PEOPLE=${body};\n`);
}

/* ------------------------------------------------------------------------------------------------ */

async function runRefresh(job, root, cfg) {
  const sel = cfg.options, dry = !!cfg.dryRun, W = 8;
  const log = s => job.log.push(s), warn = s => job.warnings.push(s);
  const prog = (label, done, total) => { job.progress = {label, done, total}; };
  const check = () => { if (job.cancelled) throw new Error('Stopped. Nothing was written.'); };

  const got = readManifest(root);
  if (!got) throw new Error(`No manifest.json or gallery/data.js found in ${root}.`);
  const mf = got.mf; mf.albums = mf.albums || []; mf.people = mf.people || [];
  const assets = mf.assets, byId = new Map(assets.map(a => [a.id, a]));
  log(`Gallery: ${root} (${assets.length.toLocaleString()} items, read from ${got.from})`);

  const api = new Immich(cfg.server, cfg.key);
  const v = await api.json('/server/version').catch(e => { throw new Error(`Cannot reach Immich at ${api.base}: ${e.message}`); });
  log(`Immich ${v.major}.${v.minor}.${v.patch}`);
  const picked = Object.keys(OPTIONS).filter(k => sel[k]);
  log(`Refreshing: ${picked.join(', ')}${dry ? ' (preview only)' : ''}`);

  // 1. details
  const details = new Map(), gone = new Set(), errs = [];
  const needDetails = ['info', 'people', 'tags', 'new', 'missing', 'verify', 'albums'].some(k => sel[k]);
  if (needDetails) {
    await pool([...byId.keys()], W, async id => {
      check();
      try { details.set(id, await api.json(`/assets/${id}`)); }
      catch (e) { if (e.code === 400 || e.code === 404) gone.add(id); else errs.push([id, e.message]); }
    }, (d, n) => prog('Reading item details', d, n));
    if (errs.length === assets.length) throw new Error(`Every request failed: ${errs[0][1]}. Check that the API key has asset.read.`);
    if (errs.length) warn(`${errs.length} item(s) could not be read (${errs[0][1]}); they were left as they were.`);
    for (const [id, d] of details) if (d.isTrashed) gone.add(id);
    if (gone.size) warn(`${gone.size} item(s) are no longer in Immich (deleted or in trash). They stay in the gallery.`);
  }

  // 2. people
  const peopleById = new Map(), hidden = new Set();
  if (sel.people || sel.pictures) {
    prog('Reading people', 0, 0);
    try { for (const p of await pagedPeople(api)) { peopleById.set(p.id, p); if (p.isHidden) hidden.add(p.id); } }
    catch (e) { warn(`People list not available (${e.message}). The key may lack person.read.`); }
  }

  // 3. faces
  const facesBy = new Map(); let facesOk = false;
  if (sel.people) {
    const probe = details.keys().next().value;
    try { if (probe) await api.json('/faces', {id: probe}); facesOk = true; }
    catch (e) { warn(`Face list not available (${e.message}); using the faces in item details (older Immich). Give the key face.read for complete face boxes.`); }
    if (facesOk) {
      let ferr = 0;
      await pool([...details.keys()], W, async id => { check(); try { facesBy.set(id, await api.json('/faces', {id})); } catch (e) { ferr++; } },
        (d, n) => prog('Reading face boxes', d, n));
      if (ferr) warn(`Face boxes failed for ${ferr} item(s); their old people and faces were kept.`);
    }
  }

  // 4. albums
  const members = new Map(), immAlbums = new Map(), tracked = [];
  let parent = null;
  if (sel.albums || sel.new) {
    prog('Reading albums', 0, 0);
    try { for (const a of (await api.json('/albums')) || []) immAlbums.set(a.id, a); }
    catch (e) { warn(`Albums not available (${e.message}). The key may lack album.read.`); }
    const byName = new Map(); for (const a of immAlbums.values()) if (!byName.has(a.albumName)) byName.set(a.albumName, a);
    const unmatched = [];
    mf.albums.forEach((ga, i) => { const im = immAlbums.get(ga.id) || byName.get(ga.name); if (im) tracked.push([i, im]); else unmatched.push(i); });
    for (const i of unmatched) {           // renamed in Immich? find the album holding the same photos
      const ga = mf.albums[i], used = new Set(tracked.map(t => t[1].id)), mine = new Set(ga.assets || []);
      let best = null, bestN = 0;
      for (const probe of [...mine].slice(0, 3)) {
        let cands; try { cands = ((await api.json('/albums', {assetId: probe})) || []).filter(c => !used.has(c.id)); } catch (e) { break; }
        for (const c of cands) { try { const {ids} = await albumAssetIds(api, c); const n = ids.filter(x => mine.has(x)).length; if (n > bestN) { best = immAlbums.get(c.id) || c; bestN = n; } } catch (e) {} }
        if (best) break;
      }
      if (best && bestN >= Math.max(1, Math.floor(mine.size / 2))) { tracked.push([i, best]); job.report.push(`Album "${ga.name}" is now called "${best.albumName}" in Immich.`); }
      else warn(`Album "${ga.name}" was not found in Immich; left as it was.`);
    }
    if (cfg.parentAlbum) { parent = byName.get(cfg.parentAlbum) || null; if (!parent) warn(`Parent album "${cfg.parentAlbum}" not found; no parent filter applied.`); }
    const todo = tracked.map(t => t[1]).concat(parent && sel.new ? [parent] : []);
    await pool(todo, W, async im => {
      check();
      try { const {ids, full} = await albumAssetIds(api, im); members.set(im.id, ids); const {assets: _x, ...rest} = full; immAlbums.set(im.id, Object.assign({}, immAlbums.get(im.id), rest)); }
      catch (e) { warn(`Could not read album "${im.albumName}": ${e.message}`); }
    }, (d, n) => prog('Reading albums', d, n));
  }

  // 5. merge information
  const cnt = {desc: 0, date: 0, exif: 0, fav: 0, people: 0, faces: 0, tags: 0, albums: 0};
  const noDesc = o => { const c = Object.assign({}, o); delete c.description; return JSON.stringify(c); };
  const thumbChanged = new Set();      // Immich made a new thumbnail (edited, rotated, re-generated)
  for (const [id, d] of details) {
    const a = byId.get(id);
    if (d.thumbhash) { if (!a.thumbhash) a.thumbhash = d.thumbhash; else if (a.thumbhash !== d.thumbhash) thumbChanged.add(id); }
    if (sel.info) {
      const ex = d.exifInfo || {}, oldEx = a.exifInfo || a.exif || {};
      const nd = String(ex.description || '').trim(), od = String(a.description || oldEx.description || '').trim();
      if (nd !== od) cnt.desc++;
      a.description = nd;
      if (Object.keys(ex).length && noDesc(ex) !== noDesc(oldEx)) cnt.exif++;
      if (Object.keys(ex).length) a.exifInfo = ex;
      if (!!a.isFavorite !== !!d.isFavorite) cnt.fav++;
      for (const k of ['isFavorite', 'localDateTime', 'fileCreatedAt', 'duration', 'width', 'height']) if (d[k] != null) a[k] = d[k];
      const t = takenOf(d);
      if (t && String(a.takenAt || '').slice(0, 10) !== String(t).slice(0, 10)) { cnt.date++; a.takenAt = t; }
      if (d.checksum && !a.immich_sha1_b64) a.immich_sha1_b64 = d.checksum;
    }
    if (sel.tags) {
      const nt = tagList(d), ov = (Array.isArray(a.tags) ? a.tags : []).map(t => t && typeof t === 'object' ? (t.value || t.name) : String(t)).sort();
      if (JSON.stringify(nt.map(t => t.value).sort()) !== JSON.stringify(ov)) cnt.tags++;
      a.tags = nt;
    }
    if (sel.people) {
      let ppl, un;
      if (facesOk) { if (!facesBy.has(id)) continue; [ppl, un] = peopleFromFaces(facesBy.get(id), hidden); }
      else {
        [ppl, un] = peopleFromAsset(d, hidden);
        if (!ppl.some(p => p.faces && p.faces.length) && !un.length && (a.people || []).some(p => p && p.faces && p.faces.length)) {
          const keep = new Set(ppl.map(p => p.name)); const old = (a.people || []).filter(p => p && keep.has(p.name)); if (old.length) ppl = old;
        }
      }
      const on = [...new Set((a.people || []).map(p => p && p.name).filter(Boolean))].sort(), nn = [...new Set(ppl.map(p => p.name))].sort();
      if (JSON.stringify(on) !== JSON.stringify(nn)) cnt.people++;
      const nf = ppl.reduce((s, p) => s + (p.faces || []).length, 0) + un.length, of = (a.people || []).reduce((s, p) => s + ((p && p.faces) || []).length, 0) + (a.unassignedFaces || []).length;
      if (nf !== of) cnt.faces++;
      a.people = ppl; a.unassignedFaces = un;
    }
  }

  // 6. new / missing media
  const haveSums = new Map();
  for (const a of assets) { const s = a.immich_sha1_b64 || (details.get(a.id) || {}).checksum; if (s) haveSums.set(s, a.id); }
  let candidates = []; const dupes = []; let notInParent = 0;
  if (sel.new) {
    const pids = parent && members.has(parent.id) ? new Set(members.get(parent.id)) : null, seen = new Set();
    for (const [, im] of tracked) for (const nid of members.get(im.id) || []) {
      if (byId.has(nid) || seen.has(nid)) continue; seen.add(nid);
      if (pids && !pids.has(nid)) { notInParent++; continue; }
      candidates.push([nid, im]);
    }
    if (candidates.length) {
      await pool(candidates, W, async ([nid]) => { check(); try { details.set(nid, await api.json(`/assets/${nid}`)); } catch (e) {} }, (d, n) => prog('Checking new items', d, n));
      candidates = candidates.filter(([nid]) => {
        const d = details.get(nid); if (!d || d.isTrashed) return false;
        if (d.checksum && haveSums.has(d.checksum)) { dupes.push([d.originalFileName, (byId.get(haveSums.get(d.checksum)) || {}).path]); return false; }
        if (d.checksum) haveSums.set(d.checksum, nid); return true;
      });
    }
    if (notInParent) warn(`${notInParent} new album item(s) are not in the parent album "${cfg.parentAlbum}", so they were left out.`);
  }
  const albumOf = new Map(); for (const [, im] of tracked) for (const x of members.get(im.id) || []) if (!albumOf.has(x)) albumOf.set(x, im.albumName || '');
  let downloads = [];
  if (candidates.length) {
    let {tpl, prefix, hits, checked} = inferTemplate(assets, details, albumOf);
    const today = new Date().toISOString().slice(0, 10);
    if (tpl) log(`New files will be named like the existing ones: ${tpl.replace('{prefix}', prefix)} (matches ${hits} of ${checked}).`);
    else { tpl = `{prefix}Added ${today}/{file}`; log(`Could not tell how existing files are named, so new ones go to ${prefix}Added ${today}/.`); }
    const taken = new Set(assets.map(a => String(a.path || '').replace(/\\/g, '/').toLowerCase()));
    for (const [nid, im] of candidates) {
      const d = details.get(nid), ex = d.exifInfo || {}, fn = d.originalFileName || nid;
      let rel = render(tpl, prefix, albumOf.get(nid) || im.albumName || '', String(takenOf(d) || ''), fn) || render('{prefix}{file}', prefix, '', '', fn);
      const abs = path.join(root, rel);
      let same = false;
      if (exists(abs) && d.checksum && fs.statSync(abs).size === ex.fileSizeInByte) same = (await sha1b64(abs)) === d.checksum;
      if (!same) rel = freePath(root, rel, taken);
      taken.add(rel.toLowerCase());
      const a = {id: nid, file: fn, path: rel, type: d.type || 'IMAGE', takenAt: takenOf(d), size: ex.fileSizeInByte, immich_sha1_b64: d.checksum,
        description: String(ex.description || '').trim(), exifInfo: ex, tags: tagList(d), isFavorite: d.isFavorite, localDateTime: d.localDateTime,
        duration: d.duration, added_by_refresh: today, _new: true, _same: same};
      try { [a.people, a.unassignedFaces] = facesOk ? peopleFromFaces(await api.json('/faces', {id: nid}), hidden) : peopleFromAsset(d, hidden); }
      catch (e) { [a.people, a.unassignedFaces] = peopleFromAsset(d, hidden); }
      downloads.push(a);
    }
  }
  if (sel.missing) await pool(assets.filter(a => a.path && !gone.has(a.id)), 16, async a => { if (!(await existsA(path.join(root, a.path)))) downloads.push(a); },
    (d, n) => prog('Looking for missing originals', d, n));

  const verifyBad = [];
  if (sel.verify) {
    const have = []; await pool(assets.filter(a => a.path), 16, async a => { if (await existsA(path.join(root, a.path))) have.push(a); });
    await pool(have, 3, async a => {
      check();
      const want = (details.get(a.id) || {}).checksum || a.immich_sha1_b64; if (!want) return;
      try { if ((await sha1b64(path.join(root, a.path))) !== want) verifyBad.push([a.path, 'differs from Immich']); }
      catch (e) { verifyBad.push([a.path, 'unreadable: ' + e.message]); }
    }, (d, n) => prog('Checking originals (read-only)', d, n));
  }

  const newCount = downloads.filter(a => a._new).length, missCount = downloads.length - newCount;
  const dlOk = [], dlFail = [];

  /* Full-size viewing copies: for photos whose ORIGINAL a browser can't draw (decided by reading the file's
     bytes, not its extension), Immich can serve a full-size JPEG (size=fullsize). */
  const fullPlan = [], fullStat = {have: 0, notNeeded: 0, unknown: 0};
  if (sel.full) {
    const pending = new Set(downloads.map(a => a.id));
    await pool(assets.concat(downloads.filter(a => a._new)), 16, async a => {
      check();
      if (a.type === 'VIDEO') return;
      const d = details.get(a.id) || {};
      let drawable;
      const orig = a.path && (await inspectImg(path.join(root, a.path)));
      if (orig && orig.why !== 'missing') drawable = orig.ok;
      else if (d.originalMimeType || pending.has(a.id)) drawable = /^image\/(jpeg|png|gif|webp|avif|bmp)$/i.test(d.originalMimeType || '');   // original not on the drive yet
      else { fullStat.unknown++; return; }
      if (drawable) { fullStat.notNeeded++; return; }
      const cur = a.full && (await inspectImg(path.join(root, a.full)));
      if (cur && cur.ok && !thumbChanged.has(a.id)) { fullStat.have++; return; }
      if (a.noFullsize && a.noFullsize === (d.thumbhash || a.thumbhash) && !thumbChanged.has(a.id)) { fullStat.noneBefore = (fullStat.noneBefore || 0) + 1; return; }
      const ex = d.exifInfo || a.exifInfo || {};
      fullPlan.push({a, est: Math.round(((+ex.exifImageWidth || 4000) * (+ex.exifImageHeight || 3000)) / 3.5), old: cur && cur.ok ? a.full : null});
    }, (dn, n) => prog('Checking which photos need full-size copies', dn, n));
  }
  const fullBytes = fullPlan.reduce((x, f) => x + f.est, 0);
  if (downloads.length || fullPlan.length) {
    const total = downloads.reduce((s, a) => s + (+((details.get(a.id) || {}).exifInfo || {}).fileSizeInByte || +a.size || 0), 0);
    let free = null; try { const st = fs.statfsSync(root); free = st.bavail * st.bsize; } catch (e) {}
    if (downloads.length) log(`Originals to download: ${newCount} new + ${missCount} missing = ${downloads.length} file(s), about ${human(total)}`);
    if (fullPlan.length) log(`Full-size copies to download: ${fullPlan.length}, roughly ${human(fullBytes)}`);
    if (free != null) log(`Free space on the drive: ${human(free)}`);
    if (dry) { downloads.slice(0, 20).forEach(a => log(`  would download ${a.path}`)); downloads = []; }
    else {
      const parts = [];
      if (downloads.length) parts.push(`${downloads.length} original(s) (${newCount} new, ${missCount} missing), about ${human(total)}`);
      if (fullPlan.length) parts.push(`${fullPlan.length} full-size cop${fullPlan.length === 1 ? 'y' : 'ies'} for photos a browser can't show, roughly ${human(fullBytes)}`);
      job.confirm = {count: downloads.length + fullPlan.length, newCount, missCount, bytes: total + fullBytes, bytesText: human(total + fullBytes),
        free, freeText: free != null ? human(free) : '', tooBig: free != null && total + fullBytes > free, text: 'Download ' + parts.join(' and ') + '?'};
      job.state = 'confirm';
      while (job.state === 'confirm') { await sleep(200); check(); }
      if (!job.confirmed) { log('Downloads skipped.'); downloads = []; fullPlan.length = 0; fullStat.skipped = true; }
      job.confirm = null;
    }
  }
  if (downloads.length) {
    let bytes = 0;
    await pool(downloads, 3, async a => {
      check();
      const dest = path.join(root, a.path), part = dest + '.part';
      try {
        if (exists(dest)) { if (a._new && a._same) { a.downloaded = true; a.checksum_ok = true; dlOk.push(a); } return; }
        await api.download(`/assets/${a.id}/original`, part, null, 4, n => { bytes += n; });
        const want = (details.get(a.id) || {}).checksum || a.immich_sha1_b64, ok = want ? (await sha1b64(part)) === want : null;
        let final = dest;
        if (exists(final)) { a.path = freePath(root, a.path, new Set()); final = path.join(root, a.path); }   // never overwrite
        fs.renameSync(part, final);
        a.downloaded = true; a.checksum_ok = ok;
        if (ok === false) warn(`${a.path}: the downloaded file does not match Immich's checksum (kept; please check it).`);
        dlOk.push(a);
      } catch (e) { dlFail.push([a.path, e.message]); }
    }, (d, n) => prog(`Downloading (${human(bytes)})`, d, n));
    log(`Transferred ${human(bytes)}.`);
    for (const a of dlOk) if (a._new) { assets.push(a); byId.set(a.id, a); }
  }
  for (const a of assets) { delete a._new; delete a._same; }

  // 7. album membership
  if (sel.albums || (sel.new && dlOk.length)) {
    for (const [i, im] of tracked) {
      if (!members.has(im.id)) continue;
      const ga = mf.albums[i], ids = members.get(im.id).filter(x => byId.has(x)); let ch = false;
      if (sel.albums) for (const [k, val] of [['name', im.albumName], ['description', im.description || '']]) if (val != null && ga[k] !== val) { ga[k] = val; ch = true; }
      ga.id = im.id;
      if (JSON.stringify(ga.assets) !== JSON.stringify(ids)) { ga.assets = ids; ch = true; }
      if (ch) cnt.albums++;
    }
    const namesOf = new Map(); for (const ga of mf.albums) for (const x of ga.assets || []) { if (!namesOf.has(x)) namesOf.set(x, []); namesOf.get(x).push(ga.name); }
    for (const a of assets) { if (typeof a.albums === 'string') a.albums = (namesOf.get(a.id) || []).join(', '); else if (Array.isArray(a.albums)) a.albums = namesOf.get(a.id) || []; }
  }

  // 8. people index + pictures
  let picNew = 0, picFail = 0, picPlan = null;
  if (sel.people || sel.pictures) {
    const old = new Map(mf.people.map(p => [p.name, p])), idx = new Map();
    for (const a of assets) for (const p of a.people || []) {
      const n = p && p.name; if (!n) continue;
      if (!idx.has(n)) idx.set(n, Object.assign({}, old.get(n) || {name: n}, {assets: []}));
      const e = idx.get(n); if (p.id && !e.id) e.id = p.id; if (!e.assets.includes(a.id)) e.assets.push(a.id);
    }
    const idByName = new Map(); for (const [pid, s] of peopleById) if (s.name && !s.isHidden && !idByName.has(s.name)) idByName.set(s.name, pid);
    for (const [n, e] of idx) {
      if (!e.id || !peopleById.has(e.id)) e.id = idByName.get(n) || e.id;
      const s = peopleById.get(e.id); if (s) for (const k of ['birthDate', 'isFavorite']) if (k in s) e[k] = s[k];
    }
    if (sel.people) {
      const added = [...idx.keys()].filter(n => !old.has(n)), removed = [...old.keys()].filter(n => n && !idx.has(n));
      mf.people = [...idx.values()];
      if (added.length) job.report.push(`People added: ${added.slice(0, 15).join(', ')}${added.length > 15 ? ' ...' : ''}`);
      if (removed.length) job.report.push(`People no longer in any photo: ${removed.slice(0, 15).join(', ')}`);
    } else for (const p of mf.people) { const e = idx.get(p.name); if (e && e.id) p.id = e.id; }
    if (sel.pictures) {
      const pdir = path.join(root, 'gallery', 'people'), stampsF = path.join(pdir, '.stamps.json'), stamps = readJSON(stampsF, {});
      const withId = mf.people.filter(p => p.id), stampOf = p => (peopleById.get(p.id) || {}).updatedAt || '';
      const okPic = new Set();          // judged by content: a missing or broken picture counts as missing
      await pool(withId, 16, async p => { if ((await inspectImg(path.join(pdir, p.id + '.jpg'))).ok) okPic.add(p.id); });
      const isNew = p => !okPic.has(p.id);
      const plan = withId.filter(p => isNew(p) || !stampOf(p) || stamps[p.id] !== stampOf(p));
      picPlan = {missing: plan.filter(isNew).length, changed: plan.filter(p => !isNew(p)).length, total: withId.length, noId: mf.people.length - withId.length};
      const todo = dry ? [] : withId;
      await pool(todo, W, async p => {
        check();
        const dest = path.join(pdir, p.id + '.jpg'), stamp = stampOf(p);
        if (plan.includes(p)) {
          const part = dest + '.part';
          try { if (exists(part)) fs.unlinkSync(part); await api.download(`/people/${p.id}/thumbnail`, part, null, 2);
            if (!(await inspectImg(part)).ok) { fs.unlinkSync(part); throw new Error('not an image'); }
            fs.renameSync(part, dest); stamps[p.id] = stamp; picNew++; }   // a derived picture, safe to refresh
          catch (e) { picFail++; }
        }
        if (exists(dest)) p.thumbnail = `gallery/people/${p.id}.jpg`;
      }, (d, n) => prog('People pictures', d, n));
      if (todo.length) writeAtomic(stampsF, JSON.stringify(stamps));
      if (picFail) warn(`${picFail} people picture(s) failed (the key may lack person.read).`);
      if (dry) for (const p of withId) if (!isNew(p)) p.thumbnail = `gallery/people/${p.id}.jpg`;
    }
  }

  // thumbnails / previews
  // Made by Immich, so replacing a missing, broken, low-resolution or changed one is safe. Originals are never touched here.
  // Each file is judged by its content: missing, not a complete browser-drawable image, or too small for its job.
  let thNew = 0, thFail = 0, smallFromImmich = 0;
  const KINDS = [['thumbnail', 'thumbs'], ['preview', 'preview']], okSet = new Set(dlOk);
  const thumbKnown = new Map();         // "id|folder" -> good relative path or null (reused when writing data.js)
  const why = {missing: 0, broken: 0, lowres: 0, changed: 0}, good = {thumbnail: 0, preview: 0}, needTypes = {};
  const need = [];
  const longOf = a => { const d = details.get(a.id) || {}, ex = d.exifInfo || a.exifInfo || {}; return Math.max(+ex.exifImageWidth || +d.width || 0, +ex.exifImageHeight || +d.height || 0); };
  await pool(assets, 16, async a => {
    check();
    for (const [kind, folder] of KINDS) {
      let found = null, info = {ok: false, why: 'missing'};
      for (const e of ['.webp', '.jpg']) {
        const r = await inspectImg(path.join(root, 'gallery', folder, a.id + e));
        if (r.why !== 'missing') { found = e; info = r; if (r.ok) break; }
      }
      let reason = info.ok ? null : info.why;
      if (info.ok && info.w && info.h) {                    // too small for its job? (e.g. a 250px thumbnail saved as the preview)
        const lng = Math.max(info.w, info.h), orig = longOf(a);
        const want = kind === 'preview' ? Math.min(1000, orig ? orig * 0.9 : 1000) : Math.min(150, orig ? orig * 0.9 : 150);
        // ...unless this is exactly what Immich served last time (its preview-size setting may be small): no endless refetching
        const th = (details.get(a.id) || {}).thumbhash || a.thumbhash || '';
        if (lng < want && !(a.smallOk && a.smallOk[kind] === th + '|' + lng)) reason = 'lowres';
      }
      if (!reason && thumbChanged.has(a.id)) reason = 'changed';
      thumbKnown.set(a.id + '|' + folder, info.ok ? `gallery/${folder}/${a.id}${found}` : null);
      if (!reason) { good[kind]++; continue; }
      why[reason]++; const t = extOf(a); needTypes[t] = (needTypes[t] || 0) + 1;
      if (sel.thumbs || okSet.has(a)) need.push([a, kind, folder, found]);
    }
  }, (d, n) => prog('Checking thumbnails and previews', d, n));
  const thNeed = need.length;
  const typesText = o => Object.entries(o).sort((x, y) => y[1] - x[1]).map(([t, n]) => `${n} ${t}`).join(', ');
  const noImmich = {}, noImmichIds = new Set();      // items Immich had no usable thumbnail/preview for
  const thForNew = dry ? newCount * 2 : 0;           // new items bring their own thumbnail + preview
  if (need.length && !dry) {
    const refreshed = new Set();
    await pool(need, W, async ([a, kind, folder, oldExt]) => {
      check();
      const d = path.join(root, 'gallery', folder), part = path.join(d, a.id + '.part');
      try {
        await fsp.rm(part, {force: true});
        const {ctype} = await api.download(`/assets/${a.id}/thumbnail`, part, {size: kind}, 2);
        const got = await inspectImg(part);
        if (got.ok && got.w && got.h) {        // remember a small result so it isn't flagged again next time
          const lng = Math.max(got.w, got.h), orig = longOf(a), th = (details.get(a.id) || {}).thumbhash || a.thumbhash || '';
          const want = kind === 'preview' ? Math.min(1000, orig ? orig * 0.9 : 1000) : Math.min(150, orig ? orig * 0.9 : 150);
          if (lng < want) { a.smallOk = Object.assign({}, a.smallOk, {[kind]: th + '|' + lng}); smallFromImmich++; }
          else if (a.smallOk) { delete a.smallOk[kind]; if (!Object.keys(a.smallOk).length) delete a.smallOk; }
        }
        if (!got.ok) { const e = new Error('Immich returned something that is not a drawable image'); e.code = 'BADIMG'; throw e; }
        const ext = got.type === 'webp' || ctype.includes('webp') ? '.webp' : '.jpg', fin = path.join(d, a.id + ext);
        await fsp.rename(part, fin);                                     // replaces only Immich-made thumbnail files
        if (oldExt && oldExt !== ext) await fsp.rm(path.join(d, a.id + oldExt), {force: true});
        refreshed.add(a.id); thumbKnown.set(a.id + '|' + folder, `gallery/${folder}/${a.id}${ext}`);
        a[kind] = `gallery/${folder}/${a.id}${ext}`; thNew++;
      } catch (e) {
        thFail++; await fsp.rm(part, {force: true}).catch(() => {});
        if (e && (e.code === 404 || e.code === 400 || e.code === 500 || e.code === 'BADIMG') && !noImmichIds.has(a.id)) { noImmichIds.add(a.id); const t = extOf(a); noImmich[t] = (noImmich[t] || 0) + 1; }
      }
    }, (d, n) => prog('Fetching thumbnails and previews', d, n));
    for (const id of refreshed) { const a = byId.get(id), d = details.get(id); if (a && d && d.thumbhash) a.thumbhash = d.thumbhash; }
  }

  // full-size copies
  let fullNew = 0, fullFail = 0, fullNone = 0;
  if (fullPlan.length && !dry) {
    const fdir = path.join(root, 'gallery', 'full'); await fsp.mkdir(fdir, {recursive: true});
    await pool(fullPlan, 3, async ({a, old}) => {
      check();
      const part = path.join(fdir, a.id + '.part');
      try {
        await fsp.rm(part, {force: true});
        const {ctype} = await api.download(`/assets/${a.id}/thumbnail`, part, {size: 'fullsize'}, 3);
        const got = await inspectImg(part), prevI = a.preview ? await inspectImg(path.join(root, a.preview)) : null;
        // Immich quietly serves the preview when it has no full-size image; don't keep that as a "full-size" copy
        if (!got.ok || (prevI && prevI.ok && got.w && prevI.w && Math.max(got.w, got.h) <= Math.max(prevI.w, prevI.h))) {
          await fsp.rm(part, {force: true}); fullNone++;
          a.noFullsize = (details.get(a.id) || {}).thumbhash || a.thumbhash || 'none';   // don't ask again until Immich regenerates it
          return;
        }
        delete a.noFullsize;
        const ext = got.type === 'webp' || ctype.includes('webp') ? '.webp' : '.jpg', rel = `gallery/full/${a.id}${ext}`;
        await fsp.rename(part, path.join(root, rel));
        if (old && old !== rel) await fsp.rm(path.join(root, old), {force: true});
        a.full = rel; thumbKnown.set(a.id + '|full', rel); fullNew++;
      } catch (e) { fullFail++; await fsp.rm(part, {force: true}).catch(() => {}); }
    }, (d, n) => prog('Fetching full-size copies', d, n));
  }

  // summary
  const S = dry ? ['Nothing was written. A real run would change:'] : [];
  if (sel.info) S.push(`Descriptions changed: ${cnt.desc}`, `Dates changed: ${cnt.date}`, `Camera or location changed: ${cnt.exif}`, `Favorites changed: ${cnt.fav}`);
  if (sel.people) S.push(`Items with changed people: ${cnt.people}`, `Items with changed face boxes: ${cnt.faces}`, `People in the gallery: ${mf.people.length}`);
  if (sel.pictures && picPlan) {
    const upToDate = picPlan.total - picPlan.missing - picPlan.changed;
    S.push(dry ? `People pictures: ${picPlan.missing + picPlan.changed} would be fetched (${picPlan.missing} missing, ${picPlan.changed} changed in Immich), ${upToDate} already up to date`
      : `People pictures: ${picNew} fetched (${picPlan.missing} missing, ${picPlan.changed} changed in Immich), ${upToDate} already up to date` + (picFail ? `, ${picFail} failed` : ''));
    if (picPlan.noId) S.push(`People without an Immich match (no picture possible): ${picPlan.noId}`);
  }
  if (sel.tags) S.push(`Items with changed tags: ${cnt.tags}`);
  if (sel.albums) S.push(`Albums changed: ${cnt.albums}`);
  if (sel.new) S.push(`New items found: ${newCount}` + (dupes.length ? ` (${dupes.length} duplicate(s) skipped)` : ''));
  if (dlOk.length || dlFail.length) S.push(`Downloaded: ${dlOk.length}` + (dlFail.length ? `, failed: ${dlFail.length}` : ''));
  {
    const bad = why.missing + why.broken + why.lowres + why.changed;
    const detail = `${why.missing} missing, ${why.broken} broken or not viewable, ${why.lowres} too low-resolution, ${why.changed} changed in Immich`;
    const fine = `${good.thumbnail.toLocaleString()} thumbnails and ${good.preview.toLocaleString()} previews already fine`;
    if (dry) S.push(`Thumbnails and previews: ${(sel.thumbs ? bad : 0) + thForNew} would be fetched (${detail}${thForNew ? `; ${thForNew} for new items` : ''}). ${fine}.`
      + (bad ? ` Needing a fix, by file type: ${typesText(needTypes)}.` : '')
      + (!sel.thumbs && bad ? ' Tick "Missing, broken or changed thumbnails and previews" to fetch them.' : ''));
    else {
      S.push(`Thumbnails and previews: ${thNew} fetched of ${thNeed} needed (${detail})` + (thFail ? `, ${thFail} failed` : '') + `. ${fine}.`
        + (bad ? ` Needing a fix, by file type: ${typesText(needTypes)}.` : ''));
      if (!sel.thumbs && bad - thNeed > 0) S.push(`Not fetched because the box was unticked: ${bad - thNeed}.`);
    }
    if (!dry && why.lowres) S.push('"Too low-resolution" means the copy on the drive was smaller than the gallery needs: previews under 1,000 pixels on the long edge, thumbnails under 150, or under 90% of the photo itself if the photo is smaller than that.');
    if (smallFromImmich) S.push(`Immich itself serves ${smallFromImmich} of these at a low resolution, so they were kept and won't be flagged again. To get sharper ones, raise Preview resolution in Immich (Administration > Settings > Image Settings), run Generate Thumbnails (All), then refresh again.`);
    if (Object.keys(noImmich).length) S.push(`Immich has no usable thumbnail or preview for ${noImmichIds.size} item(s): ${typesText(noImmich)}. In Immich, run Administration > Jobs > Generate Thumbnails (Missing), then refresh again.`);
  }
  if (sel.full) {
    const base = `${fullStat.have} already have one, ${fullStat.notNeeded.toLocaleString()} don't need one (the browser can show the original)`;
    if (dry) S.push(`Full-size copies for photos a browser can't show: ${fullPlan.length} would be fetched (roughly ${human(fullBytes)}); ${base}.`);
    else if (fullStat.skipped) S.push('Full-size copies: skipped (you chose not to download).');
    else S.push(`Full-size copies for photos a browser can't show: ${fullNew} fetched; ${base}` + (fullFail ? `; ${fullFail} failed` : '') + '.');
    if (fullStat.noneBefore) S.push(`Skipped ${fullStat.noneBefore} photo(s) Immich had no full-size image for last time. They're tried again once Immich regenerates them.`);
    if (fullNone) S.push(`Immich has no full-size image for ${fullNone} photo(s), so they show at preview size. Turn on Administration > Settings > Image Settings > Full-size image in Immich, run Generate Thumbnails (All), then refresh again.`);
  }
  if (dry && newCount) S.push(`Files that would be downloaded: ${newCount} new` + (sel.missing ? ` + ${missCount} missing` : ''));
  else if (dry && sel.missing) S.push(`Missing originals that would be downloaded: ${missCount}`);
  if (sel.verify) S.push(`Originals that differ from Immich: ${verifyBad.length}`);
  job.summary = S;
  dlFail.slice(0, 20).forEach(([p, e]) => warn(`Download failed: ${p} (${e})`));
  verifyBad.slice(0, 50).forEach(([p, e]) => warn(`Check this file: ${p} (${e})`));
  dupes.slice(0, 10).forEach(([n, p]) => job.report.push(`Duplicate skipped: ${n} (already on the drive as ${p})`));

  if (dry) { log('Preview only: nothing was written.'); return; }
  check();
  // write (backups first)
  mf.refreshed = {at: new Date().toISOString(), by: `Family Gallery app refresh ${VERSION}`, options: picked};
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15), bdir = path.join(root, 'gallery', 'backups');
  fs.mkdirSync(bdir, {recursive: true});
  for (const f of ['manifest.json', path.join('gallery', 'data.js'), path.join('gallery', 'people.js')])
    if (exists(path.join(root, f))) fs.copyFileSync(path.join(root, f), path.join(bdir, `${path.basename(f).replace(/\.(\w+)$/, '')}-${stamp}.${f.split('.').pop()}`));
  const keep = fs.readdirSync(bdir).sort(); for (const f of keep.slice(0, Math.max(0, keep.length - 15))) fs.unlinkSync(path.join(bdir, f));   // keep the last 5 runs
  if (got.from === 'manifest.json' || exists(path.join(root, 'manifest.json'))) writeAtomic(path.join(root, 'manifest.json'), JSON.stringify(mf, null, 1));
  prog('Saving', 0, 0);
  await writeDataJs(mf, root, thumbKnown);
  if (sel.people || exists(path.join(root, 'gallery', 'people.js'))) writePeopleJs(mf, root);
  fs.appendFileSync(path.join(root, 'gallery', 'refresh-log.txt'), `\n=== ${new Date().toISOString()}  ${picked.join(', ')}\n` + S.concat(job.report, job.warnings).join('\n') + '\n');
  log('Saved. The gallery will reload.');
}

/* ------------------------------------------------------------------------------------------------ */

function createRefresh(opts) {
  const root = path.resolve(opts.root), sdir = opts.settingsDir || path.join(require('os').homedir(), '.family-gallery');
  const sfile = path.join(sdir, 'immich-refresh.json');
  const enc = opts.encrypt || null, dec = opts.decrypt || null;     // Electron safeStorage when available
  const loadS = () => readJSON(sfile, {});
  const saveS = s => { try { writeAtomic(sfile, JSON.stringify(s, null, 1)); } catch (e) {} };
  const savedKey = () => { const s = loadS(); try { return s.keyEnc && dec ? dec(s.keyEnc) : (s.key || ''); } catch (e) { return ''; } };
  let job = null;

  const send = (res, code, obj) => { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(obj)); };
  const body = req => new Promise(r => { const parts = []; let n = 0; req.on('data', d => { n += d.length; if (n < 1e6) parts.push(d); }); req.on('end', () => { try { r(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { r({}); } }); });

  return async function handle(req, res, p) {
    const sub = p.slice('/api/refresh/'.length);
    if (req.method === 'POST') {          // same-origin only: a page on another site cannot start a refresh
      const host = req.headers.host || '', origin = req.headers.origin;
      if (req.headers['x-gallery'] !== '1' || (origin && origin !== 'http://' + host)) return send(res, 403, {error: 'forbidden'});
    }
    const s = loadS();
    if (!s.server) {               // first run: take the address from the exporter's config.json on the drive, if there is one
      for (const c of [path.join(root, 'config.json'), path.join(root, 'tools', 'config.json')].concat(
        exists(path.join(root, 'tools')) ? fs.readdirSync(path.join(root, 'tools')).map(d => path.join(root, 'tools', d, 'config.json')) : [])) {
        const cj = exists(c) && readJSON(c, null);
        if (cj && cj.server) { s.server = cj.server; if (!s.parentAlbum && cj.parent_album) s.parentAlbum = cj.parent_album; break; }
      }
    }
    if (sub === 'available') {
      const m = readManifest(root);
      return send(res, 200, {ok: true, version: VERSION, items: m ? m.mf.assets.length : 0, from: m && m.from, root,
        server: s.server || '', parentAlbum: s.parentAlbum || '', hasSavedKey: !!savedKey(), canEncrypt: !!enc, options: OPTIONS});
    }
    if (sub === 'status') {
      if (!job) return send(res, 200, {state: 'idle'});
      return send(res, 200, {state: job.state, log: job.log, warnings: job.warnings, report: job.report, summary: job.summary, progress: job.progress, confirm: job.confirm, error: job.error});
    }
    if (req.method !== 'POST') return send(res, 404, {error: 'not found'});
    const b = await body(req);
    if (sub === 'test') {
      try { const key = b.key || savedKey(); const api = new Immich(b.server || s.server, key); const v = await api.json('/server/version', null, null, 1);
        await api.json('/users/me', null, null, 1).catch(e => { if (e.code === 401) throw new Error('The API key was refused.'); });
        return send(res, 200, {ok: true, version: `${v.major}.${v.minor}.${v.patch}`}); }
      catch (e) { return send(res, 200, {ok: false, error: e.message}); }
    }
    if (sub === 'start') {
      if (job && (job.state === 'running' || job.state === 'confirm')) return send(res, 409, {error: 'A refresh is already running.'});
      const key = b.key || savedKey();
      if (!b.server || !key) return send(res, 400, {error: 'Enter the Immich address and API key.'});
      const ns = {server: b.server, parentAlbum: b.parentAlbum || ''};
      if (b.remember && b.key) { if (enc) ns.keyEnc = enc(b.key); else ns.key = b.key; }
      else if (b.remember !== false) { if (s.keyEnc) ns.keyEnc = s.keyEnc; if (s.key) ns.key = s.key; }   // unticking "remember" forgets it
      saveS(ns);
      const options = {}; for (const k in OPTIONS) options[k] = !!(b.options || {})[k];
      job = {state: 'running', log: [], warnings: [], report: [], summary: [], progress: null, confirm: null, cancelled: false};
      const j = job;
      runRefresh(j, root, {server: b.server, key, options, dryRun: !!b.dryRun, parentAlbum: b.parentAlbum || ''})
        .then(() => { j.state = 'done'; }, e => { j.state = 'error'; j.error = e.message; });
      return send(res, 200, {ok: true});
    }
    if (sub === 'confirm') { if (job && job.state === 'confirm') { job.confirmed = !!b.go; job.state = 'running'; } return send(res, 200, {ok: true}); }
    if (sub === 'cancel') { if (job) job.cancelled = true; if (job && job.state === 'confirm') job.state = 'running'; return send(res, 200, {ok: true}); }
    if (sub === 'forget') { saveS({server: s.server, parentAlbum: s.parentAlbum}); return send(res, 200, {ok: true}); }
    return send(res, 404, {error: 'not found'});
  };
}

module.exports = {createRefresh, _internals: {runRefresh, readManifest, freePath, inferTemplate}};
