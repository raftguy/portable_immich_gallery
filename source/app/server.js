'use strict';
/* Family Gallery local server (Node built-ins only). Serves the gallery folder and converts videos LIVE with ffmpeg
   when the browser cannot play them. Nothing is written except gallery/favorites.js, what
   Refresh from Immich (refresh.js) writes when the user starts it, <name>_stabilized / <name>_edited copies (stabilize.js) the user asks for, and that queue's
   state in tools/stabilize. */
const http = require('http'), fs = require('fs'), path = require('path'), cp = require('child_process');
const MIME = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.avif':'image/avif','.bmp':'image/bmp','.mp4':'video/mp4','.m4v':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.mkv':'video/x-matroska','.xmp':'text/plain','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.ico':'image/x-icon','.txt':'text/plain; charset=utf-8','.m3u':'audio/x-mpegurl','.heic':'image/heic'};

function startServer(opts) {
  const root = path.resolve(opts.root), win = process.platform === 'win32', exe = win ? '.exe' : '';
  const bin = opts.ffmpegDir || path.join(root, 'tools', 'ffmpeg', 'bin');
  const tool = n => fs.existsSync(path.join(bin, n + exe)) ? path.join(bin, n + exe) : n;   // falls back to PATH
  const FFM = tool('ffmpeg'), FFP = tool('ffprobe');
  let lastPing = Date.now() + 120000;
  const safe = rel => { const p = path.resolve(root, rel || ''); return (p === root || p.startsWith(root + path.sep)) ? p : null; };
  const send = (res, code, body, type) => { res.writeHead(code, {'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(body); };

  const probe = (f, cb) => cp.execFile(FFP, ['-v','error','-show_entries','format=duration:stream=codec_type,codec_name,field_order','-of','json', f], {timeout: 30000}, (e, out) => {
    try { const j = JSON.parse(out), v = j.streams.find(s => s.codec_type === 'video'), a = j.streams.find(s => s.codec_type === 'audio');
      cb(null, {duration: +(j.format && j.format.duration) || 0, v: v && v.codec_name, a: a && a.codec_name, field_order: v && v.field_order}); } catch (x) { cb(e || x); } });

  function live(q, res) {                       // remux when the contents are browser-friendly, otherwise transcode; streamed, never stored
    const f = safe(q.get('path')); if (!f || !fs.existsSync(f)) return send(res, 404, 'not found');
    probe(f, (e, m) => {
      if (e) return send(res, 500, 'ffprobe failed. Is ffmpeg in tools\\ffmpeg\\bin ?');
      const dv = m.v === 'dvvideo', inter = dv || ['tt','bb','tb','bt'].includes(m.field_order);   // Digital8/DV and other interlaced video
      const t = +q.get('t') || 0, copyV = m.v === 'h264' && !inter, copyA = !m.a || m.a === 'aac' || m.a === 'mp3';
      const args = ['-nostdin', '-v', 'error'].concat(t > 0 ? ['-ss', String(t)] : [], ['-i', f, '-map', '0:v:0', '-map', '0:a:0?'],
        inter ? ['-vf', 'bwdif=mode=send_field:parity=auto:deint=all,' + (dv ? 'crop=iw-16:ih-8:8:0,' : '') + 'scale=trunc(ih*dar/2)*2:ih,setsar=1,format=yuv420p'] : [],
        copyV ? ['-c:v','copy'] : ['-c:v','libx264','-preset','veryfast','-crf','23','-pix_fmt','yuv420p'],
        copyA ? ['-c:a','copy'] : ['-c:a','aac','-b:a','160k','-ac','2'],
        ['-sn','-movflags','frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1']);
      const ff = cp.spawn(FFM, args, {stdio: ['ignore','pipe','pipe']});
      ff.on('error', () => send(res, 500, 'could not start ffmpeg'));
      res.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store'});
      ff.stdout.pipe(res); ff.stderr.on('data', d => console.error(String(d).trim()));
      res.on('close', () => ff.kill('SIGKILL'));
    });
  }
  function vlc(q, res) {
    const f = safe(q.get('path'));
    if (!f || !fs.existsSync(f) || !f.startsWith(path.join(root, 'library') + path.sep)) return send(res, 404, 'not found');
    const c = [path.join(root,'tools','VideoLAN','VLC','vlc.exe'), path.join(root,'tools','vlc','vlc.exe'), 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe', 'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe', '/Applications/VLC.app/Contents/MacOS/VLC'];
    const v = c.find(x => fs.existsSync(x)) || 'vlc';
    const p = cp.spawn(v, [f], {detached: true, stdio: 'ignore'}); p.on('error', () => {}); p.unref();
    send(res, 200, 'ok');
  }
  // Photos the browser can't show (RAW, HEIC, TIFF, ...): the viewer asks here only after the browser failed.
  // imgconv.js uses the big JPEG inside the file if there is one, otherwise ffmpeg. Streamed, never stored.
  // ?path=library/...  &w=480 for a small version (grid tiles); without w the full picture.
  const {convert} = require('./imgconv');
  let imgBusy = 0; const imgWait = [];
  const imgSlot = fn => { if (imgBusy < 3) { imgBusy++; fn(); } else imgWait.push(fn); };
  const imgDone = () => { imgBusy--; const n = imgWait.shift(); if (n) { imgBusy++; n(); } };
  function image(q, res) {
    const f = safe(q.get('path')), w = Math.min(8192, Math.max(0, parseInt(q.get('w'), 10) || 0));
    if (!f || !fs.existsSync(f) || !fs.statSync(f).isFile()) return send(res, 404, 'not found');
    imgSlot(() => convert(FFM, f, w, FFP).then(r => {
      if (!res.writableEnded) { res.writeHead(200, {'Content-Type': 'image/jpeg', 'Content-Length': r.jpg.length, 'Cache-Control': 'private, max-age=3600', 'X-Converted': r.how}); res.end(r.jpg); }
    }, e => {
      const m = String(e && e.message || e), old = /invalid data|moov atom|could not find codec|unknown|not supported/i.test(m);
      send(res, 415, 'This picture could not be converted: ' + m + (old ? '. The ffmpeg in tools\\ffmpeg\\bin may be too old for this file type (HEIC needs ffmpeg 7.1 or newer).' : ''));
    }).finally(imgDone));
  }
  function file(req, res, f) {
    fs.stat(f, (e, st) => {
      if (e || !st.isFile()) return send(res, 404, 'not found');
      const type = MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', r = req.headers.range, h = {'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache'};
      const m = r && /bytes=(\d*)-(\d*)/.exec(r);
      if (m) { const s = m[1] ? +m[1] : 0, en = Math.min(m[2] ? +m[2] : st.size - 1, st.size - 1);
        if (s >= st.size || en < s) { res.writeHead(416, {'Content-Range': 'bytes */' + st.size}); return res.end(); }
        res.writeHead(206, Object.assign(h, {'Content-Range': `bytes ${s}-${en}/${st.size}`, 'Content-Length': en - s + 1})); fs.createReadStream(f, {start: s, end: en}).pipe(res);
      } else { res.writeHead(200, Object.assign(h, {'Content-Length': st.size})); fs.createReadStream(f).pipe(res); }
    });
  }
  let refresh = null;                                                // Refresh from Immich (refresh.js); optional
  try { refresh = require('./refresh').createRefresh({root, settingsDir: opts.settingsDir, encrypt: opts.encrypt, decrypt: opts.decrypt}); } catch (e) { console.error('refresh unavailable: ' + e.message); }
  let stabilize = null;                                              // background Stabilize / Clean up jobs (stabilize.js); optional
  try { stabilize = require('./stabilize').createStabilize({root, ffmpeg: FFM, ffprobe: FFP}); } catch (e) { console.error('stabilize unavailable: ' + e.message); }
  let updates = null;                                                // Check for updates (updates.js); optional
  try { updates = require('./updates').createUpdates({root, onInstall: opts.onUpdateInstall}); } catch (e) { console.error('updates unavailable: ' + e.message); }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams; let p; try { p = decodeURIComponent(u.pathname); } catch (e) { return send(res, 400, 'bad'); }
    if (stabilize && p.startsWith('/api/stabilize/')) return stabilize(req, res, p, q).catch(e => send(res, 500, String(e && e.message)));
    if (updates && p.startsWith('/api/update/')) return updates(req, res, p, q).catch(e => send(res, 500, String(e && e.message)));
    if (refresh && p.startsWith('/api/refresh/')) return refresh(req, res, p).catch(e => send(res, 500, String(e && e.message)));
    if (refresh && p === '/refresh') return file(req, res, path.join(__dirname, 'refresh.html'));
    if (stabilize && p === '/queue') return file(req, res, path.join(__dirname, 'queue.html'));     // Video jobs page (stabilize / clean up queue)
    if (req.method === 'POST' && p === '/api/favorites') {            // the ONLY thing this server writes
      const parts = []; let n = 0;
      req.on('data', d => { n += d.length; if (n < 5e6) parts.push(d); });
      req.on('end', () => { const b = Buffer.concat(parts).toString('utf8');
        if (n >= 5e6 || !b.startsWith('window.FAVORITES=')) return send(res, 400, 'bad');
        const dst = path.join(root, 'gallery', 'favorites.js'); fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.writeFileSync(dst + '.tmp', b); fs.renameSync(dst + '.tmp', dst); send(res, 200, 'saved'); });
      return;
    }
    if (p === '/api/ping') { lastPing = Date.now(); return send(res, 200, 'ok'); }
    if (p === '/api/probe') { const f = safe(q.get('path')); if (!f) return send(res, 404, '{}'); return probe(f, (e, m) => send(res, 200, JSON.stringify(m || {}), 'application/json')); }
    if (p === '/live') return live(q, res);
    if (p === '/api/vlc') return vlc(q, res);
    if (p === '/api/image') return image(q, res);
    const f = safe(p === '/' ? 'START HERE.html' : p.replace(/^\/+/, '')); if (!f) return send(res, 403, 'no');
    file(req, res, f);
  });
  return new Promise(resolve => {
    const go = port => { server.once('error', e => { if (e.code === 'EADDRINUSE' && port) go(0); });   // 48731 busy -> any free port
      server.listen(port, '127.0.0.1', () => {
        if (opts.idleQuit) setInterval(() => { if (Date.now() - lastPing > 60000) process.exit(0); }, 10000);
        resolve({port: server.address().port, server}); }); };
    go(opts.port === undefined ? 48731 : opts.port);
  });
}
module.exports = {startServer};
if (require.main === module) {
  const a = process.argv.slice(2), get = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  startServer({root: get('--root') || process.cwd(), idleQuit: a.includes('--open')}).then(({port}) => {
    const u = `http://127.0.0.1:${port}/`; console.log('Family Gallery running at ' + u + '  (close this window to stop)');
    if (a.includes('--open')) cp.exec(process.platform === 'win32' ? `start "" "${u}"` : process.platform === 'darwin' ? `open "${u}"` : `xdg-open "${u}"`);
  });
}
