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
  new: ['media', false], missing: ['media', false], thumbs: ['info', true], verify: ['media', false],
};
const WIN_BAD = /[<>:"/\\|?*\x00-\x1f]/g;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const human = n => { n = +n || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return i ? n.toFixed(1) + ' ' + u[i] : n + ' B'; };
const exists = p => { try { fs.accessSync(p); return true; } catch (e) { return false; } };
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch (e) { return d; } };
function writeAtomic(p, data) { fs.mkdirSync(path.dirname(p), {recursive: true}); fs.writeFileSync(p + '.tmp', data); fs.renameSync(p + '.tmp', p); }
function sha1b64(p) { return new Promise((res, rej) => { const h = crypto.createHash('sha1'); fs.createReadStream(p).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest('base64'))); }); }
function validImg(p) {        // a real JPEG / PNG / WebP / AVIF file (not empty, not a TIFF or an error page saved as .jpg)
  try {
    const fd = fs.openSync(p, 'r'), b = Buffer.alloc(12), n = fs.readSync(fd, b, 0, 12, 0); fs.closeSync(fd);
    if (n < 4) return false;
    return (b[0] === 0xff && b[1] === 0xd8) || b.toString('hex', 0, 4) === '89504e47' ||
      (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') || b.toString('latin1', 4, 8) === 'ftyp';
  } catch (e) { return false; }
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

function writeDataJs(mf, root) {
  const find = (folder, id) => { for (const e of ['.webp', '.jpg']) if (exists(path.join(root, 'gallery', folder, id + e))) return `gallery/${folder}/${id}${e}`; return null; };
  const copy = JSON.parse(JSON.stringify(mf));
  const ok = rel => rel && exists(path.join(root, rel)) && validImg(path.join(root, rel));
  for (const a of copy.assets) for (const [k, f] of [['thumbnail', 'thumbs'], ['preview', 'preview']]) { const v = ok(a[k]) ? a[k] : find(f, a.id); if (v && ok(v)) a[k] = v; else delete a[k]; }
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
  if (sel.missing) for (const a of assets) if (a.path && !gone.has(a.id) && !exists(path.join(root, a.path))) downloads.push(a);

  const verifyBad = [];
  if (sel.verify) {
    const have = assets.filter(a => a.path && exists(path.join(root, a.path)));
    await pool(have, 3, async a => {
      check();
      const want = (details.get(a.id) || {}).checksum || a.immich_sha1_b64; if (!want) return;
      try { if ((await sha1b64(path.join(root, a.path))) !== want) verifyBad.push([a.path, 'differs from Immich']); }
      catch (e) { verifyBad.push([a.path, 'unreadable: ' + e.message]); }
    }, (d, n) => prog('Checking originals (read-only)', d, n));
  }

  const newCount = downloads.filter(a => a._new).length, missCount = downloads.length - newCount;
  const dlOk = [], dlFail = [];
  if (downloads.length) {
    const total = downloads.reduce((s, a) => s + (+((details.get(a.id) || {}).exifInfo || {}).fileSizeInByte || +a.size || 0), 0);
    let free = null; try { const st = fs.statfsSync(root); free = st.bavail * st.bsize; } catch (e) {}
    log(`To download: ${newCount} new + ${missCount} missing = ${downloads.length} file(s), about ${human(total)}` + (free != null ? `; free space ${human(free)}` : ''));
    if (dry) { downloads.slice(0, 20).forEach(a => log(`  would download ${a.path}`)); downloads = []; }
    else {
      job.confirm = {count: downloads.length, newCount, missCount, bytes: total, bytesText: human(total), free, freeText: free != null ? human(free) : '', tooBig: free != null && total > free};
      job.state = 'confirm';
      while (job.state === 'confirm') { await sleep(200); check(); }
      if (!job.confirmed) { log('Downloads skipped.'); downloads = []; }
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
      const isNew = p => !exists(path.join(pdir, p.id + '.jpg'));
      const plan = withId.filter(p => isNew(p) || !stampOf(p) || stamps[p.id] !== stampOf(p));
      picPlan = {missing: plan.filter(isNew).length, changed: plan.filter(p => !isNew(p)).length};
      const todo = dry ? [] : withId;
      await pool(todo, W, async p => {
        check();
        const dest = path.join(pdir, p.id + '.jpg'), stamp = stampOf(p);
        if (plan.includes(p)) {
          const part = dest + '.part';
          try { if (exists(part)) fs.unlinkSync(part); await api.download(`/people/${p.id}/thumbnail`, part, null, 2); fs.renameSync(part, dest); stamps[p.id] = stamp; picNew++; }   // a derived picture, safe to refresh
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
  // (thumbnails and previews are made by Immich, so refreshing a changed one is safe; originals are never touched here)
  let thNew = 0, thFail = 0;
  const KINDS = [['thumbnail', 'thumbs'], ['preview', 'preview']], okSet = new Set(dlOk);
  const onDisk = (a, folder) => ['.jpg', '.webp'].find(e => exists(path.join(root, 'gallery', folder, a.id + e)));
  const have = (a, folder) => { const e = onDisk(a, folder); return e && validImg(path.join(root, 'gallery', folder, a.id + e)) ? e : null; };
  let thMissing = 0, thChanged = 0, thBroken = 0; const missTypes = {};
  for (const a of assets) for (const [, folder] of KINDS) {
    if (!have(a, folder)) { thMissing++; if (onDisk(a, folder)) thBroken++; const t = extOf(a); missTypes[t] = (missTypes[t] || 0) + 1; }
    else if (thumbChanged.has(a.id)) thChanged++;
  }
  const typesText = o => Object.entries(o).sort((x, y) => y[1] - x[1]).map(([t, n]) => `${n} ${t}`).join(', ');
  const noImmich = {}, noImmichIds = new Set();      // items Immich had no thumbnail/preview for
  const thForNew = dry ? newCount * 2 : 0;      // new items bring their own thumbnail + preview
  if ((sel.thumbs || dlOk.length) && !dry) {
    const need = [];
    for (const a of assets) {
      if (!sel.thumbs && !okSet.has(a)) continue;
      for (const [kind, folder] of KINDS) {
        const ext = have(a, folder);
        if (!ext) need.push([a, kind, folder, onDisk(a, folder) || null]);     // missing, or broken (replaced)
        else if (sel.thumbs && thumbChanged.has(a.id)) need.push([a, kind, folder, ext]);
      }
    }
    const refreshed = new Set();
    await pool(need, W, async ([a, kind, folder, oldExt]) => {
      check();
      const d = path.join(root, 'gallery', folder), part = path.join(d, a.id + '.part');
      try {
        if (exists(part)) fs.unlinkSync(part);
        const {ctype} = await api.download(`/assets/${a.id}/thumbnail`, part, {size: kind}, 2);
        const ext = ctype.includes('webp') ? '.webp' : '.jpg', fin = path.join(d, a.id + ext);
        if (oldExt) { fs.renameSync(part, fin); if (oldExt !== ext) fs.rmSync(path.join(d, a.id + oldExt), {force: true}); refreshed.add(a.id); }
        else if (!exists(fin)) fs.renameSync(part, fin); else fs.unlinkSync(part);
        a[kind] = `gallery/${folder}/${a.id}${ext}`; thNew++;
      } catch (e) {
        thFail++; try { if (exists(part)) fs.unlinkSync(part); } catch (x) {}
        if (e && (e.code === 404 || e.code === 400 || e.code === 500) && !noImmichIds.has(a.id)) { noImmichIds.add(a.id); const t = extOf(a); noImmich[t] = (noImmich[t] || 0) + 1; }
      }
    }, (d, n) => prog('Thumbnails and previews', d, n));
    for (const id of refreshed) { const a = byId.get(id), d = details.get(id); if (a && d && d.thumbhash) a.thumbhash = d.thumbhash; }
  }

  // summary
  const S = dry ? ['Nothing was written. A real run would change:'] : [];
  if (sel.info) S.push(`Descriptions changed: ${cnt.desc}`, `Dates changed: ${cnt.date}`, `Camera or location changed: ${cnt.exif}`, `Favorites changed: ${cnt.fav}`);
  if (sel.people) S.push(`Items with changed people: ${cnt.people}`, `Items with changed face boxes: ${cnt.faces}`, `People in the gallery: ${mf.people.length}`);
  if (sel.pictures && picPlan) S.push(dry ? `People pictures that would be fetched: ${picPlan.missing + picPlan.changed} (${picPlan.missing} new, ${picPlan.changed} changed in Immich)`
    : `People pictures fetched: ${picNew} (${picPlan.missing} new, ${picPlan.changed} changed in Immich)` + (picFail ? `, failed: ${picFail}` : ''));
  if (sel.tags) S.push(`Items with changed tags: ${cnt.tags}`);
  if (sel.albums) S.push(`Albums changed: ${cnt.albums}`);
  if (sel.new) S.push(`New items found: ${newCount}` + (dupes.length ? ` (${dupes.length} duplicate(s) skipped)` : ''));
  if (dlOk.length || dlFail.length) S.push(`Downloaded: ${dlOk.length}` + (dlFail.length ? `, failed: ${dlFail.length}` : ''));
  if (details.size || thMissing) {
    if (dry) S.push(`Thumbnails and previews that would be fetched: ${sel.thumbs ? thMissing + thChanged + thForNew : thForNew}`
      + ` (${thMissing} missing${thBroken ? ` of which ${thBroken} broken` : ''}, ${thChanged} changed in Immich${thForNew ? `, ${thForNew} for new items` : ''})`
      + (thMissing ? `. Missing by file type: ${typesText(missTypes)}` : '')
      + (!sel.thumbs && (thMissing || thChanged) ? '. Tick "Missing, broken or changed thumbnails and previews" to fetch them.' : ''));
    else {
      if (thNew || thFail) S.push(`Thumbnails and previews fetched: ${thNew}` + (thBroken ? ` (${thBroken} replaced broken files)` : '') + (thFail ? `, failed: ${thFail}` : ''));
      if (Object.keys(noImmich).length) S.push(`Immich has no thumbnail or preview for ${Object.values(noImmich).reduce((x, y) => x + y, 0)} item(s): ${typesText(noImmich)}. Check Immich's Jobs page (Generate Thumbnails) and run the refresh again.`);
      const left = sel.thumbs ? 0 : thMissing + thChanged;
      if (left) S.push(`Thumbnails and previews not fetched: ${thMissing} missing, ${thChanged} changed in Immich (tick "Missing, broken or changed thumbnails and previews" to fetch them)`);
    }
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
  writeDataJs(mf, root);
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
