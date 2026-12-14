'use strict';
/* "Check for updates" for the gallery app. Reads the drive's updater settings (tools/update/), asks the update site
   for update.json, and on request starts tools/update/update.ps1 (which closes the app, updates, and reopens it).
   Only GET requests to the update site; nothing on the drive is written here. */
const fs = require('fs'), path = require('path'), https = require('https'), http = require('http'), cp = require('child_process');

function ver(v) { return String(v || '0').split(/[.-]/).map(n => parseInt(n, 10) || 0); }
function newer(a, b) { const x = ver(a), y = ver(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }

function getJson(url, hops = 5) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, {headers: {'User-Agent': 'portable-gallery-updater', 'Accept': 'application/json, */*'}, timeout: 15000}, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops > 0) {
        res.resume(); return resolve(getJson(new URL(res.headers.location, url).toString(), hops - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('the update site answered ' + res.statusCode)); }
      const parts = []; let n = 0;
      res.on('data', d => { n += d.length; if (n < 2e6) parts.push(d); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8').replace(/^﻿/, ''))); } catch (e) { reject(new Error('the update site sent something unexpected')); } });
    });
    req.on('timeout', () => req.destroy(new Error('no answer from the update site (slow or no internet)')));
    req.on('error', reject);
  });
}

function createUpdates({root, onInstall}) {
  const dir = path.join(root, 'tools', 'update'), ps1 = path.join(dir, 'update.ps1');
  const current = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'installed.json'), 'utf8').replace(/^﻿/, '')).version || '1.0.0'; } catch (e) { return '1.0.0'; } };
  const base = () => {
    try { const l = fs.readFileSync(path.join(dir, 'update-url.txt'), 'utf8').split(/\r?\n/).map(s => s.trim()).find(s => /^https?:\/\//i.test(s));
      return l ? (l.endsWith('/') ? l : l + '/') : null; } catch (e) { return null; }
  };
  let cache = null;
  async function check(fresh) {
    const cur = current(), b = base(), canInstall = process.platform === 'win32' && fs.existsSync(ps1);
    const out = {supported: !!b || fs.existsSync(ps1), current: cur, canInstall};
    if (!b) return Object.assign(out, {available: false, reason: 'no update address in tools/update/update-url.txt'});
    if (cache && !fresh && Date.now() - cache.t < 6 * 3600e3) return Object.assign(out, cache.r, {available: newer(cache.r.latest, cur)});
    const m = await getJson(b + 'update.json?' + Date.now());
    const r = {latest: String(m.version || ''), notes: Array.isArray(m.notes) ? m.notes.map(String) : [], date: m.date || ''};
    cache = {t: Date.now(), r};
    return Object.assign(out, r, {available: newer(r.latest, cur)});
  }
  function install() {
    if (process.platform !== 'win32') throw new Error('Installing from the app works on Windows. On this computer, run the updater by hand.');
    if (!fs.existsSync(ps1)) throw new Error('The updater (tools\\update\\update.ps1) is not on this drive.');
    // its own console window, so the person sees progress; -Relaunch reopens the gallery when it is done
    const args = ['/c', 'start', '"Gallery update"', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass',
                  '-File', `"${ps1}"`, '-Root', `"${root.replace(/\\$/, '\\.')}"`, '-Yes', '-Relaunch'];   // "E:\" would end in \" 
    const p = cp.spawn(process.env.ComSpec || 'cmd.exe', args, {detached: true, stdio: 'ignore', windowsVerbatimArguments: true, cwd: root});
    p.unref();
    if (onInstall) setTimeout(onInstall, 600);   // the app must close so app.asar can be replaced
  }
  const send = (res, code, obj) => { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(obj)); };
  return async function handle(req, res, p, q) {
    if (p === '/api/update/check' && req.method === 'GET') {
      try { return send(res, 200, await check(q.get('fresh') === '1')); }
      catch (e) { return send(res, 200, {supported: true, current: current(), available: false, error: e.message, canInstall: process.platform === 'win32' && fs.existsSync(ps1)}); }
    }
    if (p === '/api/update/install' && req.method === 'POST') {
      if (req.headers['x-gallery'] !== '1') return send(res, 403, {error: 'bad request'});   // only the gallery page may ask
      try { install(); return send(res, 200, {ok: true}); } catch (e) { return send(res, 400, {error: e.message}); }
    }
    return send(res, 404, {error: 'not found'});
  };
}
module.exports = {createUpdates, newer};
