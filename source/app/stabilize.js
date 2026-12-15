'use strict';
/* stabilize.js - background video jobs for the Family Gallery app (Node built-ins only): Stabilize and Clean up.

   Started from the player's gear menu or from the Video jobs page (/queue). Jobs run one at a time, in the order
   they were added (a job started from the player goes next). The queue is saved in tools/stabilize/queue.json and
   carries on the next time the app starts.

   Stabilize  ->  <name>_stabilized.<ext>
     vidstab (ffmpeg, two passes: measure the shake, then smooth the camera path with a small automatic zoom).
     Strengths: jitter | normal | strong | tripod.  "gyroflow" uses the camera's own motion sensor data with Gyroflow
     (tools/gyroflow/Gyroflow.exe or tools/gyroflow/<folder>/Gyroflow.exe, an optional download), only for files that carry such data (GoPro, Sony, DJI,
     Insta360, some Canon models). If ffmpeg has no vidstab, the built-in "deshake" filter is used instead.
   Clean up   ->  <name>_edited.<ext>
     For Digital8/DV tapes and other interlaced or standard-definition video: deinterlace (bwdif; 60 fps keeps every
     field, 30 fps for a film-like look), deblock, denoise, smooth the coarse DV colour, crop the noisy tape edges,
     fix the 4:3 / 16:9 shape (square pixels, 720 lines high for SD) and convert SD colours to HD.
     Options (strength): 60 (default) | 30 | 60s (60 fps and stabilized too).

   Both keep .mov/.mp4/.m4v (other formats such as .avi become .mp4), copy the original's metadata (dates, GPS,
   camera tags) and set the file's modified date to the original's, so they can be uploaded to Immich later.
   The original is never changed. A job writes to a hidden .<name>.part file and renames it when finished.

   Time estimates: seconds of work per second of 1080p30 video, per method, start from typical values and are
   re-learned from every finished job (tools/stabilize/speed.json), so they fit this computer after a job or two.

   HTTP (paths are relative to the gallery root, e.g. library/2024/movie001.mov; kind = stabilize | cleanup):
     GET  /api/stabilize/status?path=&kind=         {state: none|queued|running|done|failed|skipped, progress, left, est, out, strength, error}
     GET  /api/stabilize/info?path=                  {probe, motion, cleanup (eligible), gyroflow, est: {stabilize:{..}, cleanup:{..}}, jobs: {stabilize, cleanup}}
     POST /api/stabilize/start?path=&kind=&strength=&redo=1&top=1   (top: run it next)
     POST /api/stabilize/cancel?path=&kind=          stops / removes it (also clears a failed one)
     GET  /api/stabilize/queue                       running + waiting jobs with time left, recent history, speeds
     POST /api/stabilize/batch    {items:[{path, kind, strength}], redo}   adds many
     POST /api/stabilize/probe    {paths:[...]}                            size, length, interlacing, motion data (cached)
     POST /api/stabilize/estimate {items:[{path, kind, strength}], redo}   seconds in total
     POST /api/stabilize/clear    forget finished / failed jobs in the list
     POST /api/stabilize/pause?on=1|0   hold the queue after the current job
*/
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os'), crypto = require('crypto');

const KEEP_EXT = /^\.(mov|mp4|m4v)$/i;
const FMT = {'.mov': 'mov', '.mp4': 'mp4', '.m4v': 'mp4'};
const SUFFIX = {stabilize: '_stabilized', cleanup: '_edited'};
const COPY_RE = /_(stabilized|edited)\.[^./\\]+$/i;
/* Strength: how much of the camera movement is kept. smoothing = frames averaged each side of the current one
   (a slow, deliberate pan survives; quick shake is removed). tripod = lock the framing to the first frame. */
const STRENGTH = {
  jitter:   {smoothing: 6,  optzoom: 2, label: 'Jitter only'},
  normal:   {smoothing: 20, optzoom: 2, label: 'Normal'},
  strong:   {smoothing: 45, optzoom: 2, label: 'Strong'},
  tripod:   {smoothing: 0,  optzoom: 1, tripod: 1, label: 'Tripod'},
  gyroflow: {label: 'Gyroflow (motion sensor)'}
};
const CLEAN = {
  '60':  {fps: 60, label: 'Smooth motion (60 fps)'},
  '30':  {fps: 30, label: 'Film-like (30 fps)'},
  '60s': {fps: 60, stab: true, label: 'Smooth motion + stabilize'}
};
/* typical seconds of work per second of 1080p30 video (a 4-core PC); replaced by measured values as jobs finish */
const SPEED0 = {vidstab: 1.8, deshake: 1.0, clean: 1.6, cleanstab: 2.4, gyroflow: 0.8};
/* Gyroflow reads motion data from these cameras (https://docs.gyroflow.xyz/app/getting-started/supported-cameras).
   Fujifilm, Nikon, Panasonic and most Canon stills cameras record none. */
const MOTION_TAGS = /^(gpmd|rtmd|camm|djmd|dbgi|mett)$/i;
const MOTION_HANDLER = /gopro met|camm|insta360|dji meta|gyro|\bimu\b/i;
const MOTION_MODEL = /gopro|hero\s?\d|insta360|\bone\s?(r|rs|x\d?)\b|\bace pro|osmo|\bdji\b|avata|mavic|eos r5 m(ar)?k ?ii|r5 mark ii|r6 mark iii|\br6 ?v\b|\bc50\b|\bc80\b|\bc400\b|ilce-|ilme-|zv-e|zv-1|dsc-rx0|\bfx30?\b|\bfx6\b|runcam|caddx|walksnail/i;

function createStabilize({root, ffmpeg, ffprobe, gyroflow}) {
  root = path.resolve(root);
  const safe = rel => { const p = path.resolve(root, String(rel || '').replace(/^\/+/, '')); return (p !== root && p.startsWith(root + path.sep)) ? p : null; };
  const relOf = abs => path.relative(root, abs).split(path.sep).join('/');
  const outFor = (src, kind) => {
    const ext = path.extname(src), base = path.basename(src, ext);
    return path.join(path.dirname(src), base + SUFFIX[kind] + (KEEP_EXT.test(ext) ? ext : '.mp4'));
  };
  const partFor = out => path.join(path.dirname(out), '.' + path.basename(out) + '.part');
  const dataDir = path.join(root, 'tools', 'stabilize');
  const dataFile = n => path.join(dataDir, n);
  const readJson = (n, d) => { try { return JSON.parse(fs.readFileSync(dataFile(n), 'utf8')); } catch (e) { return d; } };
  const saveTimers = {};
  function writeJson(n, obj) {         // debounced, written via a temp file so a pulled drive can't leave half a file
    clearTimeout(saveTimers[n]);
    saveTimers[n] = setTimeout(() => {
      try { fs.mkdirSync(dataDir, {recursive: true}); const t = dataFile(n + '.tmp'); fs.writeFileSync(t, JSON.stringify(obj)); fs.renameSync(t, dataFile(n)); }
      catch (e) { /* read-only drive: keep going in memory */ }
    }, 300);
  }
  // Gyroflow.exe in tools/gyroflow (or one folder down, as the zip unpacks); checked at most every 10 s
  let gyroCache = {t: 0, f: null};
  const gyroExe = () => {
    if (Date.now() - gyroCache.t < 10000) return gyroCache.f;
    const d = path.join(root, 'tools', 'gyroflow'), name = /^gyroflow(\.exe)?$/i, isFile = f => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } };
    let f = gyroflow && isFile(gyroflow) ? gyroflow : null;
    try {
      if (!f) for (const e of fs.readdirSync(d, {withFileTypes: true})) {
        const full = path.join(d, e.name);
        if (name.test(e.name) && isFile(full)) { f = full; break; }
        let dir = false; try { dir = fs.statSync(full).isDirectory(); } catch (x) { /* broken link */ }
        if (dir) { const sub = fs.readdirSync(path.join(d, e.name)).find(n => name.test(n) && isFile(path.join(d, e.name, n))); if (sub) { f = path.join(d, e.name, sub); break; } }
      }
    } catch (e) { /* no tools/gyroflow */ }
    gyroCache = {t: Date.now(), f};
    return f;
  };

  /* ---------- probing (cached by path + size + date) ---------- */
  const probes = readJson('probe.json', {});
  const lower = t => { const o = {}; Object.keys(t || {}).forEach(k => { o[k.toLowerCase()] = t[k]; }); return o; };
  function probe(src) {
    let st; try { st = fs.statSync(src); } catch (e) { return Promise.resolve(null); }
    const key = relOf(src), sig = 'v2:' + st.size + ':' + Math.round(st.mtimeMs);
    const c = probes[key]; if (c && c.sig === sig) return Promise.resolve(c);
    return new Promise(res => cp.execFile(ffprobe, ['-v', 'error', '-show_entries',
      'format=duration:format_tags:stream=index,codec_type,codec_name,codec_tag_string,width,height,avg_frame_rate,r_frame_rate,field_order,display_aspect_ratio:stream_tags',
      '-of', 'json', src], {timeout: 30000, windowsHide: true, maxBuffer: 4 << 20}, (e, out) => {
      let j; try { j = JSON.parse(String(out)); } catch (x) { return res(null); }
      const ss = j.streams || [], v = ss.find(s => s.codec_type === 'video') || {}, ft = lower((j.format || {}).tags);
      const fr = s => { const m = /^(\d+)\/(\d+)$/.exec(s || ''); return m && +m[2] ? +m[1] / +m[2] : 0; };
      let fps = fr(v.avg_frame_rate) || fr(v.r_frame_rate) || 30; if (fps > 240 || fps < 1) fps = 30;
      const make = ft.make || ft['com.apple.quicktime.make'] || '', model = ft.model || ft['com.apple.quicktime.model'] || '';
      const handlers = ss.map(s => { const t = lower(s.tags); return t.handler_name || ''; }).join(' | ');
      const tags = ss.map(s => s.codec_tag_string || '').filter(t => !/^\[/.test(t));
      const tagHit = tags.find(t => MOTION_TAGS.test(t)), hHit = MOTION_HANDLER.exec(handlers);
      const motion = tagHit ? 'data track (' + tagHit + ')' : hHit ? 'data track (' + hHit[0] + ')' :
        MOTION_MODEL.test([make, model, ft.encoder, ft.firmware].filter(Boolean).join(' ')) ? 'camera (' + [make, model].filter(Boolean).join(' ') + ')' :
        /\.insv$/i.test(src) ? 'Insta360 file' : '';
      const fo = v.field_order || '', dm = /^(\d+):(\d+)$/.exec(v.display_aspect_ratio || ''), dar = dm && +dm[2] ? +dm[1] / +dm[2] : (v.height ? v.width / v.height : 0);
      const r = {sig, dur: +(j.format || {}).duration || 0, w: v.width || 0, h: v.height || 0, fps: Math.round(fps * 100) / 100, codec: v.codec_name || '',
        field: fo, interlaced: /^(tt|bb|tb|bt)$/.test(fo) || v.codec_name === 'dvvideo', dv: v.codec_name === 'dvvideo', dar: Math.round(dar * 1000) / 1000, make, model, motion};
      if (e && !r.dur) return res(null);
      probes[key] = r; writeJson('probe.json', probes); res(r);
    }));
  }
  const cleanOk = pr => !!pr && (pr.interlaced || (pr.h > 0 && pr.h <= 576));

  /* ---------- time estimates ---------- */
  const speeds = Object.assign({}, SPEED0, readJson('speed.json', {}));
  let vidstab = null, deblockOk = false;
  function methodFor(kind, strength) {
    if (kind === 'cleanup') return CLEAN[strength] && CLEAN[strength].stab ? 'cleanstab' : 'clean';
    if (strength === 'gyroflow') return 'gyroflow';
    return vidstab === false ? 'deshake' : 'vidstab';
  }
  /* work = seconds of 1080p30-equivalent video. Clean up of SD makes a bigger 60 fps picture, so it counts the output */
  function workUnits(pr, kind, strength) {
    if (!pr || !(pr.dur > 0)) return 0;
    if (kind === 'cleanup' && pr.h <= 576) return pr.dur * (960 * 720 * ((CLEAN[strength] || CLEAN['60']).fps === 60 && pr.interlaced ? 60 : 30)) / (1920 * 1080 * 29.97);
    return pr.dur * Math.max(0.05, (pr.w * pr.h * (pr.fps || 30)) / (1920 * 1080 * 29.97));
  }
  const estimate = (pr, kind, strength) => { const u = workUnits(pr, kind, strength); return u ? Math.round(u * speeds[methodFor(kind, strength)] + 3) : 0; };
  function learn(method, u, secs) {
    if (!(u > 1) || !(secs > 2)) return;
    const s = secs / u, old = speeds[method] || s;
    speeds[method] = Math.round((old * 0.4 + s * 0.6) * 1000) / 1000;
    writeJson('speed.json', speeds);
  }

  /* ---------- jobs ---------- */
  const jobs = new Map();       // key "kind|abs src"
  const queue = [];             // keys waiting, in order
  const history = [];           // finished / failed / skipped jobs, newest first (max 200)
  let running = null, paused = false;
  const keyOf = (kind, src) => kind + '|' + src;
  const persist = () => writeJson('queue.json', {paused,
    items: (running ? [running] : []).concat(queue).map(k => jobs.get(k)).filter(Boolean).map(j => ({path: j.rel, kind: j.kind, strength: j.strength, redo: j.redo})),
    history: history.map(h => ({path: h.rel, kind: h.kind, strength: h.strength, state: h.state, error: h.error, took: h.took, finished: h.finished, method: h.method}))});

  function hasVidstab() {
    if (vidstab !== null) return Promise.resolve(vidstab);
    return new Promise(res => cp.execFile(ffmpeg, ['-hide_banner', '-filters'], {timeout: 20000, windowsHide: true, maxBuffer: 4 << 20},
      (e, out) => { const s = String(out); vidstab = !e && /vidstabdetect/.test(s); deblockOk = !e && /\bdeblock\b/.test(s); res(vidstab); }));
  }
  const made = new Map();       // which option an existing copy was made with (read once from its comment tag)
  function madeWith(out) {
    let sz = 0; try { sz = fs.statSync(out).size; } catch (e) { return null; }
    const c = made.get(out); if (c && c.key === sz) return c.strength;
    made.set(out, {key: sz, strength: null});
    cp.execFile(ffprobe, ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'default=nw=1:nk=1', out], {timeout: 20000, windowsHide: true}, (e, o) => {
      const m = /(?:strength|option): (\w+)/.exec(String(o)); made.set(out, {key: sz, strength: m ? m[1] : null});
    });
    return null;
  }
  function timeLeft(j) {
    if (j.state === 'queued') return j.est || 0;
    if (j.state !== 'running') return 0;
    const el = (Date.now() - j.started) / 1000, p = j.progress, est = j.est || 0;
    if (!est && p < 0.02) return 0;
    const byEst = Math.max(est * (1 - p), est - el), byRate = p > 0.01 ? el * (1 - p) / p : byEst;
    const w = est ? Math.min(1, p * 4) : 1;       // trust the measured rate more as the job goes on
    return Math.max(1, Math.round(w * byRate + (1 - w) * byEst));
  }
  function status(src, kind) {
    const j = jobs.get(keyOf(kind, src)), out = outFor(src, kind), base = {kind, out: relOf(out)};
    if (j && j.state !== 'done') return Object.assign(base, {state: j.state, progress: j.progress, method: j.method, error: j.error, strength: j.strength,
      est: j.est, left: timeLeft(j), position: j.state === 'queued' ? queue.indexOf(j.key) + 1 : 0});
    if (fs.existsSync(out)) return Object.assign(base, {state: 'done', progress: 1, method: j && j.method, strength: (j && j.strength) || madeWith(out)});
    return Object.assign(base, {state: 'none', progress: 0});
  }
  const label = (kind, s) => kind === 'cleanup' ? 'Clean up, ' + (CLEAN[s] || CLEAN['60']).label : 'Stabilize, ' + (STRENGTH[s] || STRENGTH.normal).label;
  const pub = j => ({path: j.rel, kind: j.kind, strength: j.strength, label: label(j.kind, j.strength), state: j.state, progress: j.progress,
    est: j.est, left: timeLeft(j), error: j.error, out: relOf(outFor(j.src, j.kind)), method: j.method, took: j.took, finished: j.finished});

  // runs a program, passing each stdout line to onLine (progress)
  function spawnJob(job, exe, args, onLine) {
    return new Promise((resolve, reject) => {
      const p = cp.spawn(exe, args, {cwd: os.tmpdir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
      job.proc = p;
      let err = '', buf = '';
      p.stdout.on('data', d => { buf += d; let i; while ((i = buf.search(/[\r\n]/)) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); } });
      p.stderr.on('data', d => { err = (err + d).slice(-3000); });
      p.on('error', reject);
      p.on('close', code => { job.proc = null; code === 0 ? resolve() : reject(new Error(job.cancelled ? 'cancelled' : (err.trim().split('\n').pop() || path.basename(exe) + ' exit ' + code))); });
    });
  }
  function ff(job, args, dur, from, span) {
    return spawnJob(job, ffmpeg, ['-nostdin', '-hide_banner', '-v', 'error', '-progress', 'pipe:1', '-y'].concat(args), line => {
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (m && dur > 0) job.progress = Math.min(0.99, from + span * Math.min(1, (+m[1] / 1e6) / dur));
    });
  }
  const encArgs = (job, ext, comment, extra) => ['-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p'].concat(extra || [],
    ['-c:a', 'aac', '-b:a', '256k', '-metadata', 'comment=' + comment, '-movflags', '+faststart+use_metadata_tags', '-f', FMT[ext] || 'mp4', job.part]);

  function vidstabFilters(S, trf) {
    return {
      // careful motion analysis: fine search steps, keeps low-contrast areas, more shake allowed for handheld cameras
      detect: 'vidstabdetect=shakiness=8:accuracy=15:stepsize=4:mincontrast=0.2' + (S.tripod ? ':tripod=1' : '') + ':result=' + trf,
      // gaussian path smoothing keeps deliberate pans; optzoom=2 adapts the zoom per shot so edges stay filled without over-cropping
      transform: 'vidstabtransform=input=' + trf + (S.tripod ? ':tripod=1' : ':smoothing=' + S.smoothing + ':optalgo=gauss') + ':optzoom=' + S.optzoom + ':zoomspeed=0.2:interpol=bicubic'
    };
  }

  async function runStabilize(job, pr, trf) {
    const ext = path.extname(job.out).toLowerCase(), src = job.src, dur = pr.dur;
    if (job.strength === 'gyroflow') return runGyroflow(job, pr, ext);
    const vs = await hasVidstab();
    job.method = vs ? 'vidstab' : 'deshake';
    const enc = encArgs(job, ext, 'Stabilized copy of ' + path.basename(src) + ' (strength: ' + job.strength + ', ' + job.method + ')');
    if (vs) {
      const f = vidstabFilters(STRENGTH[job.strength] || STRENGTH.normal, trf);
      await ff(job, ['-i', src, '-map', '0:v:0', '-vf', f.detect, '-f', 'null', '-'], dur, 0, 0.3);
      if (job.cancelled) throw new Error('cancelled');
      await ff(job, ['-i', src, '-vf', f.transform + ',unsharp=5:5:0.6:3:3:0.3'].concat(enc), dur, 0.3, 0.7);
    } else {
      await ff(job, ['-i', src, '-vf', 'deshake=rx=32:ry=32,unsharp=5:5:0.6:3:3:0.3'].concat(enc), dur, 0, 1);
    }
  }

  /* Clean up for tapes. bwdif rebuilds full frames from each field (DV is bottom field first); the tape edges and the
     head-switching noise at the bottom are cropped; hqdn3d removes tape noise over space and time; DV keeps only a
     quarter of the colour detail sideways, so the colour planes (not the brightness) are smoothed to hide blocky colour
     edges; then square pixels at 720 lines with a mild sharpen, and BT.601 -> BT.709 colours so HD players show them right. */
  async function runCleanup(job, pr, trf) {
    const C = CLEAN[job.strength] || CLEAN['60'], ext = path.extname(job.out).toLowerCase(), src = job.src, dur = pr.dur;
    await hasVidstab();
    const sd = pr.h <= 576, parity = pr.dv || pr.field === 'bb' || pr.field === 'bt' ? 'bff' : (pr.field === 'tt' || pr.field === 'tb' ? 'tff' : 'auto');
    const pre = [];
    if (pr.interlaced) pre.push('bwdif=mode=' + (C.fps === 60 ? 'send_field' : 'send_frame') + ':parity=' + parity + ':deint=all');
    if (sd) pre.push('crop=iw-16:ih-8:8:0');
    if (deblockOk && sd) pre.push('deblock=filter=weak:block=8');
    pre.push(sd ? 'hqdn3d=4:4:6:6' : 'hqdn3d=2:2:3:3');
    const f = C.stab && vidstab ? vidstabFilters(STRENGTH.normal, trf) : null;
    const post = ['format=yuv444p', 'gblur=sigma=' + (pr.dv ? '1.6' : '0.8') + ':sigmaV=0.5:planes=6'];
    // SD tapes are 4:3 or 16:9 (the picture is stored 720 wide either way): 960x720 or 1280x720 with square pixels
    post.push(sd ? 'scale=w=' + (pr.dar > 1.55 ? 1280 : 960) + ':h=720:flags=lanczos+accurate_rnd:in_color_matrix=bt601:out_color_matrix=bt709'
                 : 'scale=w=2*trunc(ih*dar/2):h=ih:flags=lanczos+accurate_rnd');
    post.push('setsar=1', 'unsharp=5:5:' + (sd ? '0.7' : '0.4') + ':5:5:0', 'format=yuv420p');
    job.method = (pr.interlaced ? 'bwdif ' + C.fps + 'p' : 'progressive') + (f ? ' + vidstab' : '');
    const enc = encArgs(job, ext, 'Cleaned-up copy of ' + path.basename(src) + ' (option: ' + job.strength + ', ' + job.method + ')',
      sd ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []);
    if (f) {
      await ff(job, ['-i', src, '-map', '0:v:0', '-vf', pre.concat(f.detect).join(','), '-f', 'null', '-'], dur, 0, 0.3);
      if (job.cancelled) throw new Error('cancelled');
      await ff(job, ['-i', src, '-vf', pre.concat(f.transform, post).join(',')].concat(enc), dur, 0.3, 0.7);
    } else {
      await ff(job, ['-i', src, '-vf', pre.concat(post).join(',')].concat(enc), dur, 0, 1);
    }
  }

  /* Gyroflow renders with the camera's motion data (lens profile picked automatically), then ffmpeg copies the
     picture into the final file with the original's audio and metadata. */
  async function runGyroflow(job, pr, ext) {
    const exe = gyroExe(); if (!exe) throw new Error('Gyroflow is not installed (Check for updates, optional parts)');
    job.method = 'gyroflow';
    const tmp = path.join(path.dirname(job.out), '.' + path.basename(job.out) + '.gyro.mp4');
    try { fs.unlinkSync(tmp); } catch (e) { /* none */ }
    const params = "{ 'codec': 'H.264/AVC', 'output_path': '" + tmp.replace(/\\/g, '/').replace(/'/g, "\\'") + "' }";
    try {
      await spawnJob(job, exe, [job.src, '-f', '--stdout-progress', '-p', params], line => {
        const m = /progress:\s*(\d+)\s*\/\s*(\d+)/i.exec(line);
        if (m && +m[2] > 0) job.progress = Math.min(0.95, 0.95 * (+m[1] / +m[2]));
      });
      if (job.cancelled) throw new Error('cancelled');
      if (!fs.existsSync(tmp)) throw new Error('Gyroflow made no file (does this video have motion data?)');
      await ff(job, ['-i', tmp, '-i', job.src, '-map', '0:v:0', '-map', '1:a?', '-map_metadata', '1', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k',
        '-metadata', 'comment=Stabilized copy of ' + path.basename(job.src) + ' (strength: gyroflow, gyroflow)',
        '-movflags', '+faststart+use_metadata_tags', '-f', FMT[ext] || 'mp4', job.part], pr.dur, 0.95, 0.05);
    } finally { [tmp, tmp + '.tmp'].forEach(f => { try { fs.unlinkSync(f); } catch (e) { /* none */ } }); }
  }

  async function run(key) {
    const job = jobs.get(key);
    const trf = 'gvp-stab-' + crypto.createHash('md5').update(key).digest('hex').slice(0, 12) + '.trf';   // in os.tmpdir() (ffmpeg's cwd), so no path escaping
    job.state = 'running'; job.progress = 0; job.started = Date.now(); job.error = null;
    job.out = outFor(job.src, job.kind); job.part = partFor(job.out);
    try {
      try { fs.unlinkSync(job.part); } catch (e) { /* none */ }
      const pr = await probe(job.src);
      if (!pr || !pr.dur) throw new Error('could not read this video');
      await hasVidstab();
      job.est = estimate(pr, job.kind, job.strength) || job.est;
      if (job.kind === 'cleanup' && !cleanOk(pr)) { job.state = 'skipped'; job.error = 'not tape, interlaced or standard-definition video, nothing to clean up'; return; }
      if (job.strength === 'gyroflow' && !pr.motion) { job.state = 'skipped'; job.error = 'no motion sensor data in this file'; return; }
      if (job.kind === 'cleanup') await runCleanup(job, pr, trf); else await runStabilize(job, pr, trf);
      // replacing an older copy: on Windows it can still be open for a moment (the player streaming it), so retry briefly
      for (let i = 0; ; i++) {
        try { fs.renameSync(job.part, job.out); break; }
        catch (e) { if (i >= 20 || !fs.existsSync(job.out)) throw e; await new Promise(r => setTimeout(r, 500)); }
      }
      made.delete(job.out);
      try { const st = fs.statSync(job.src); fs.utimesSync(job.out, st.atime, st.mtime); } catch (e) { /* keep going */ }
      job.took = Math.round((Date.now() - job.started) / 1000);
      learn(methodFor(job.kind, job.strength), workUnits(pr, job.kind, job.strength), job.took);
      job.state = 'done'; job.progress = 1;
    } catch (e) {
      try { fs.unlinkSync(job.part); } catch (x) { /* none */ }
      if (!job.cancelled) { job.state = 'failed'; job.error = String(e && e.message || e); console.error(job.kind + ' failed: ' + job.src + ': ' + job.error); }
    } finally {
      try { fs.unlinkSync(path.join(os.tmpdir(), trf)); } catch (e) { /* none */ }
      job.finished = Date.now(); job.proc = null;
      if (job.cancelled) jobs.delete(key);
      else { history.unshift(job); if (history.length > 200) history.length = 200; }
      running = null; persist(); pump();
    }
  }
  function pump() {
    if (running || paused || !queue.length) return;
    running = queue.shift();
    run(running);
  }
  function add(src, kind, strength, redo, top) {
    kind = SUFFIX[kind] ? kind : 'stabilize';
    strength = kind === 'cleanup' ? (CLEAN[strength] ? strength : '60') : (STRENGTH[strength] ? strength : 'normal');
    const s = status(src, kind), key = keyOf(kind, src);
    if (s.state === 'queued' || s.state === 'running' || (s.state === 'done' && !redo)) return false;
    const old = jobs.get(key), hi = history.indexOf(old); if (hi >= 0) history.splice(hi, 1);
    const pr = probes[relOf(src)];
    const job = {key, src, rel: relOf(src), kind, strength, redo: !!redo, state: 'queued', progress: 0, method: null, error: null, proc: null, cancelled: false,
      est: pr && pr.sig ? estimate(pr, kind, strength) : 0};
    jobs.set(key, job);
    if (top) queue.unshift(key); else queue.push(key);
    if (!job.est) probe(src).then(p => { if (p && job.state === 'queued') job.est = estimate(p, kind, strength); });
    return true;
  }
  function cancel(src, kind) {
    const key = keyOf(kind, src), j = jobs.get(key);
    if (!j || j.state === 'done') return status(src, kind);
    if (j.state === 'failed' || j.state === 'skipped') { jobs.delete(key); const hi = history.indexOf(j); if (hi >= 0) history.splice(hi, 1); persist(); return status(src, kind); }
    j.cancelled = true;
    const qi = queue.indexOf(key); if (qi >= 0) { queue.splice(qi, 1); jobs.delete(key); }
    if (j.proc) j.proc.kill();
    persist();
    const out = outFor(src, kind), had = fs.existsSync(out);       // a redo that was stopped keeps the earlier copy
    return {kind, state: had ? 'done' : 'none', progress: had ? 1 : 0, out: relOf(out), strength: had ? madeWith(out) : undefined};
  }
  function stopAll() { queue.length = 0; jobs.forEach(j => { j.cancelled = true; if (j.proc) try { j.proc.kill(); } catch (e) { /* gone */ } }); }
  process.on('exit', stopAll);

  // carry on with the saved queue (a job that was running when the app closed starts again from the beginning)
  (function resume() {
    const saved = readJson('queue.json', null); if (!saved) return;
    paused = !!saved.paused;
    (saved.history || []).forEach(h => { const src = safe(h.path); if (!src) return;
      const j = {key: keyOf(h.kind, src), src, rel: h.path, kind: h.kind, strength: h.strength, state: h.state, error: h.error, took: h.took, finished: h.finished, method: h.method, progress: h.state === 'done' ? 1 : 0};
      history.push(j); if (h.state !== 'done' && !jobs.has(j.key)) jobs.set(j.key, j); });
    (saved.items || []).forEach(it => { const src = safe(it.path); if (src && fs.existsSync(src)) add(src, it.kind, it.strength, it.redo); });
    hasVidstab();
    setTimeout(pump, 3000);       // let the app open first
  })();

  function queueInfo() {
    const items = (running ? [running] : []).concat(queue).map(k => jobs.get(k)).filter(Boolean).map(pub);
    return {paused, items, total: items.reduce((a, j) => a + (j.left || 0), 0), unknown: items.filter(j => !j.left).length,
      history: history.slice(0, 100).map(pub), speeds, gyroflow: !!gyroExe(), vidstab};
  }
  async function info(src) {
    const pr = await probe(src);
    await hasVidstab();
    const est = {stabilize: {}, cleanup: {}};
    Object.keys(STRENGTH).forEach(s => { est.stabilize[s] = estimate(pr, 'stabilize', s); });
    Object.keys(CLEAN).forEach(s => { est.cleanup[s] = estimate(pr, 'cleanup', s); });
    const q = queueInfo();
    return {probe: pr && Object.assign({}, pr, {sig: undefined}), motion: pr ? pr.motion : '', cleanup: cleanOk(pr), gyroflow: q.gyroflow, vidstab,
      est, waiting: q.items.length, jobs: {stabilize: status(src, 'stabilize'), cleanup: status(src, 'cleanup')}};
  }
  function readBody(req) {
    return new Promise((res, rej) => { let b = ''; req.on('data', d => { b += d; if (b.length > 8e6) { rej(new Error('too big')); req.destroy(); } });
      req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } }); req.on('error', rej); });
  }
  async function mapLimit(list, n, fn) {
    const out = new Array(list.length); let i = 0;
    await Promise.all(Array.from({length: Math.min(n, list.length)}, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
    return out;
  }
  const usable = src => { try { return !!src && !COPY_RE.test(src) && fs.statSync(src).isFile(); } catch (e) { return false; } };
  const slim = (pr, src) => pr && Object.assign({}, pr, {sig: undefined, cleanup: cleanOk(pr),
    has: {stabilize: fs.existsSync(outFor(src, 'stabilize')), cleanup: fs.existsSync(outFor(src, 'cleanup'))}});

  return async function handle(req, res, p, q) {
    const send = (code, obj) => { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(obj)); };
    const kind = q.get('kind') === 'cleanup' ? 'cleanup' : 'stabilize', post = req.method === 'POST';
    if (p === '/api/stabilize/queue') return send(200, queueInfo());
    if (post && p === '/api/stabilize/clear') { history.forEach(h => { if (jobs.get(h.key) === h) jobs.delete(h.key); }); history.length = 0; persist(); return send(200, queueInfo()); }
    if (post && p === '/api/stabilize/pause') { paused = q.get('on') !== '0'; persist(); pump(); return send(200, queueInfo()); }
    if (post && p === '/api/stabilize/probe') {
      const b = await readBody(req), paths = (b.paths || []).slice(0, 500);
      const r = await mapLimit(paths, 4, async rel => { const src = safe(rel); return usable(src) ? slim(await probe(src), src) : null; });
      const results = {}; paths.forEach((rel, i) => { results[rel] = r[i]; });
      await hasVidstab();
      return send(200, {results, speeds, gyroflow: !!gyroExe()});
    }
    if (post && (p === '/api/stabilize/batch' || p === '/api/stabilize/estimate')) {
      const b = await readBody(req), items = b.items || [], adding = p.endsWith('batch');
      let added = 0, skipped = 0, total = 0, unknown = 0;
      for (const it of items) {
        const src = safe(it.path), k = it.kind === 'cleanup' ? 'cleanup' : 'stabilize';
        if (!usable(src)) { skipped++; continue; }
        if (adding) { if (add(src, k, it.strength, !!b.redo)) added++; else skipped++; continue; }
        const s = status(src, k); if ((s.state === 'done' && !b.redo) || s.state === 'queued' || s.state === 'running') { skipped++; continue; }
        const pr = probes[relOf(src)], e = pr && pr.sig ? estimate(pr, k, it.strength) : 0;
        if (e) total += e; else unknown++;
      }
      if (adding) { persist(); pump(); return send(200, Object.assign({added, skipped}, queueInfo())); }
      return send(200, {total, unknown, skipped});
    }
    const src = safe(q.get('path'));
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) return send(404, {error: 'not found'});
    if (COPY_RE.test(src)) return send(400, {error: 'this is already a stabilized or edited copy'});
    if (p === '/api/stabilize/status') return send(200, status(src, kind));
    if (p === '/api/stabilize/info') return send(200, await info(src));
    if (!post) return send(405, {error: 'use POST'});
    if (p === '/api/stabilize/start') { add(src, kind, q.get('strength'), q.get('redo') === '1', q.get('top') === '1'); persist(); pump(); return send(200, status(src, kind)); }
    if (p === '/api/stabilize/cancel') return send(200, cancel(src, kind));
    return send(404, {error: 'unknown'});
  };
}

module.exports = {createStabilize};
