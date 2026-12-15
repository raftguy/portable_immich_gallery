'use strict';
/* stabilize.js - on-demand video stabilization for the Family Gallery app (Node built-ins only).

   The player asks for it ("Stabilize" in its gear menu). The job runs in the background, one at a time, with ffmpeg:
     pass 1  vidstabdetect   measures the shake
     pass 2  vidstabtransform smooths the camera path (with a small automatic zoom so no black edges show),
             light sharpening, H.264 (crf 18) + AAC
   If this ffmpeg has no vidstab, the built-in single-pass "deshake" filter is used instead.

   The result is written next to the original as  <name>_stabilized.<ext>  (.mov/.mp4/.m4v keep their extension,
   other formats such as .avi become .mp4), with the original's metadata (dates, GPS/location, camera tags)
   copied over and the file's modified date set to the original's, so it can be uploaded to Immich later.
   Rotation is applied to the picture itself, so the copy needs no rotation flag. The original is never changed.

   Strength (?strength=): jitter | normal (default) | strong | tripod.   ?redo=1 replaces an existing copy (the old one stays until the new one is finished).

   HTTP (all take ?path=<path relative to the gallery root, e.g. library/2024/movie001.mov>):
     GET  /api/stabilize/status   {state: none|queued|running|done|failed, progress 0..1, out, method, error}
     POST /api/stabilize/start    starts (or joins) the job, returns the status
     POST /api/stabilize/cancel   stops a queued or running job and removes its partial file
*/
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os'), crypto = require('crypto');

const KEEP_EXT = /^\.(mov|mp4|m4v)$/i;
/* Strength: how much of the camera movement is kept. smoothing = frames averaged each side of the current one
   (a slow, deliberate pan survives; quick shake is removed). tripod = lock the framing to the first frame. */
const STRENGTH = {
  jitter: {smoothing: 6,  optzoom: 2, label: 'Jitter only'},
  normal: {smoothing: 20, optzoom: 2, label: 'Normal'},
  strong: {smoothing: 45, optzoom: 2, label: 'Strong'},
  tripod: {smoothing: 0,  optzoom: 1, tripod: 1, label: 'Tripod'}
};
const FMT = {'.mov': 'mov', '.mp4': 'mp4', '.m4v': 'mp4'};

function createStabilize({root, ffmpeg, ffprobe}) {
  root = path.resolve(root);
  const safe = rel => { const p = path.resolve(root, rel || ''); return (p !== root && p.startsWith(root + path.sep)) ? p : null; };
  const relOf = abs => path.relative(root, abs).split(path.sep).join('/');
  const outFor = src => {
    const ext = path.extname(src), base = path.basename(src, ext);
    return path.join(path.dirname(src), base + '_stabilized' + (KEEP_EXT.test(ext) ? ext : '.mp4'));
  };
  const partFor = out => path.join(path.dirname(out), '.' + path.basename(out) + '.part');
  const jobs = new Map(), queue = [];   // key: absolute source path
  let running = null, vidstab = null;

  function hasVidstab() {
    if (vidstab !== null) return Promise.resolve(vidstab);
    return new Promise(res => cp.execFile(ffmpeg, ['-hide_banner', '-filters'], {timeout: 20000, windowsHide: true},
      (e, out) => res(vidstab = !e && /vidstabdetect/.test(String(out)))));
  }
  function duration(src) {
    return new Promise(res => cp.execFile(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src],
      {timeout: 30000, windowsHide: true}, (e, out) => res(+String(out).trim() || 0)));
  }
  // which strength an existing copy was made with (read once from its comment tag, then remembered)
  const made = new Map();
  function madeWith(out) {
    let mt = 0; try { mt = fs.statSync(out).size; } catch (e) { return null; }
    const c = made.get(out); if (c && c.key === mt) return c.strength;
    made.set(out, {key: mt, strength: null});
    cp.execFile(ffprobe, ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'default=nw=1:nk=1', out], {timeout: 20000, windowsHide: true}, (e, o) => {
      const m = /strength: (\w+)/.exec(String(o)); made.set(out, {key: mt, strength: m ? m[1] : 'normal'});
    });
    return null;
  }
  function status(src) {
    const j = jobs.get(src), out = outFor(src);
    if (j && j.state !== 'done') return {state: j.state, progress: j.progress, method: j.method, error: j.error, strength: j.strength, out: relOf(out)};
    if (fs.existsSync(out)) return {state: 'done', progress: 1, out: relOf(out), method: j && j.method, strength: (j && j.strength) || madeWith(out)};
    return {state: 'none', progress: 0, out: relOf(out)};
  }
  // runs ffmpeg, reporting progress from -progress pipe:1 (out_time_us) as a fraction of dur
  function ff(job, args, dur, from, span) {
    return new Promise((resolve, reject) => {
      const p = cp.spawn(ffmpeg, ['-nostdin', '-hide_banner', '-v', 'error', '-progress', 'pipe:1', '-y'].concat(args),
        {cwd: os.tmpdir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
      job.proc = p;
      let err = '', buf = '';
      p.stdout.on('data', d => {
        buf += d; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (m && dur > 0) job.progress = Math.min(0.99, from + span * Math.min(1, (+m[1] / 1e6) / dur));
        }
      });
      p.stderr.on('data', d => { err = (err + d).slice(-2000); });
      p.on('error', reject);
      p.on('close', code => { job.proc = null; code === 0 ? resolve() : reject(new Error(job.cancelled ? 'cancelled' : (err.trim().split('\n').pop() || 'ffmpeg exit ' + code))); });
    });
  }
  async function run(src) {
    const job = jobs.get(src), S = STRENGTH[job.strength] || STRENGTH.normal, out = outFor(src), part = partFor(out), ext = path.extname(out).toLowerCase();
    const trf = 'gvp-stab-' + crypto.createHash('md5').update(src).digest('hex').slice(0, 12) + '.trf';   // in os.tmpdir() (ffmpeg's cwd), so no path escaping
    job.state = 'running'; job.progress = 0;
    try {
      try { fs.unlinkSync(part); } catch (e) { /* none */ }
      const dur = await duration(src), vs = await hasVidstab();
      job.method = vs ? 'vidstab' : 'deshake';
      const enc = ['-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0',
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '256k',
        '-metadata', 'comment=Stabilized copy of ' + path.basename(src) + ' (strength: ' + job.strength + ', ' + job.method + ')',
        '-movflags', '+faststart+use_metadata_tags', '-f', FMT[ext] || 'mp4', part];
      if (vs) {
        // careful motion analysis: fine search steps, keeps low-contrast areas, more shake allowed for handheld DSLR
        await ff(job, ['-i', src, '-map', '0:v:0', '-vf', 'vidstabdetect=shakiness=8:accuracy=15:stepsize=4:mincontrast=0.2' + (S.tripod ? ':tripod=1' : '') + ':result=' + trf, '-f', 'null', '-'], dur, 0, 0.35);
        if (job.cancelled) throw new Error('cancelled');
        // gaussian path smoothing keeps deliberate pans; optzoom=2 adapts the zoom per shot so edges stay filled without over-cropping
        const tv = 'vidstabtransform=input=' + trf + (S.tripod ? ':tripod=1' : ':smoothing=' + S.smoothing + ':optalgo=gauss') +
          ':optzoom=' + S.optzoom + ':zoomspeed=0.2:interpol=bicubic';
        await ff(job, ['-i', src, '-vf', tv + ',unsharp=5:5:0.6:3:3:0.3'].concat(enc), dur, 0.35, 0.65);
      } else {
        await ff(job, ['-i', src, '-vf', 'deshake=rx=32:ry=32,unsharp=5:5:0.6:3:3:0.3'].concat(enc), dur, 0, 1);
      }
      // replacing an older copy: on Windows it can still be open for a moment (the player streaming it), so retry briefly
      for (let i = 0; ; i++) {
        try { fs.renameSync(part, out); break; }
        catch (e) { if (i >= 20 || !fs.existsSync(out)) throw e; await new Promise(r => setTimeout(r, 500)); }
      }
      made.delete(out);
      try { const st = fs.statSync(src); fs.utimesSync(out, st.atime, st.mtime); } catch (e) { /* keep going */ }
      job.state = 'done'; job.progress = 1;
    } catch (e) {
      try { fs.unlinkSync(part); } catch (x) { /* none */ }
      if (job.cancelled) jobs.delete(src);
      else { job.state = 'failed'; job.error = String(e && e.message || e); console.error('stabilize failed: ' + src + ': ' + job.error); }
    } finally {
      try { fs.unlinkSync(path.join(os.tmpdir(), trf)); } catch (e) { /* none */ }
      running = null; pump();
    }
  }
  function pump() {
    if (running || !queue.length) return;
    running = queue.shift();
    run(running);
  }
  function start(src, strength, redo) {
    strength = STRENGTH[strength] ? strength : 'normal';
    const s = status(src);
    if (s.state === 'queued' || s.state === 'running' || (s.state === 'done' && !redo)) return s;
    jobs.set(src, {state: 'queued', progress: 0, method: null, error: null, proc: null, cancelled: false, strength});
    queue.push(src); pump();
    return status(src);
  }
  function cancel(src) {
    const j = jobs.get(src);
    if (!j || j.state === 'done') return status(src);
    j.cancelled = true;
    const qi = queue.indexOf(src); if (qi >= 0) { queue.splice(qi, 1); jobs.delete(src); }
    if (j.proc) j.proc.kill();
    return {state: 'none', progress: 0, out: relOf(outFor(src))};
  }
  function stopAll() { queue.length = 0; jobs.forEach(j => { j.cancelled = true; if (j.proc) j.proc.kill(); }); }
  process.on('exit', stopAll);

  return async function handle(req, res, p, q) {
    const send = (code, obj) => { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(obj)); };
    const src = safe(q.get('path'));
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) return send(404, {error: 'not found'});
    if (/_stabilized\.[^.]+$/i.test(src)) return send(400, {error: 'already a stabilized copy'});
    if (p === '/api/stabilize/status') return send(200, status(src));
    if (req.method !== 'POST') return send(405, {error: 'use POST'});
    if (p === '/api/stabilize/start') return send(200, start(src, q.get('strength'), q.get('redo') === '1'));
    if (p === '/api/stabilize/cancel') return send(200, cancel(src));
    return send(404, {error: 'unknown'});
  };
}

module.exports = {createStabilize};
