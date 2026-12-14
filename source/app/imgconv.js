'use strict';
/* Photos the browser can't decode (RAW, HEIC, TIFF, ...): no list of formats here.
   1. If the file carries a big ordinary JPEG inside (every RAW camera file does), hand that out.
   2. Otherwise ffmpeg decodes the file (TIFF, HEIC/HEIF with ffmpeg 7.1 or newer, ...).
   The result is streamed as a JPEG and never written to disk. */
const fs = require('fs'), cp = require('child_process');

// ---- find the largest baseline/progressive JPEG inside a file ---------------------
const SOF_OK = new Set([0xC0, 0xC1, 0xC2]);           // lossless JPEG (raw sensor data) is not viewable
function jpegAt(b, s) {                                // -> {s, e, w, h} or null
  let p = s + 2, w = 0, h = 0, guard = 0;
  while (p < b.length - 4 && guard++ < 5000) {
    if (b[p] !== 0xFF) return null;
    let m = b[p + 1]; while (m === 0xFF && p < b.length - 2) { p++; m = b[p + 1]; }
    if (m === 0xD9) return w && h ? {s, e: p + 2, w, h} : null;
    if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) { p += 2; continue; }
    const len = b.readUInt16BE(p + 2); if (len < 2) return null;
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      if (!SOF_OK.has(m)) return null;
      h = b.readUInt16BE(p + 5); w = b.readUInt16BE(p + 7);
    }
    p += 2 + len;
    if (m === 0xDA) {                                  // entropy-coded data: skip to the next real marker
      for (;;) { p = b.indexOf(0xFF, p); if (p < 0 || p >= b.length - 1) return null;
        const n = b[p + 1]; if (n === 0x00 || (n >= 0xD0 && n <= 0xD7) || n === 0xFF) { p += n === 0xFF ? 1 : 2; continue; } break; }
    }
  }
  return null;
}
function biggestJpeg(b) {
  let best = null, p = 0;
  while ((p = b.indexOf(Buffer.from([0xFF, 0xD8, 0xFF]), p)) >= 0) {
    const j = jpegAt(b, p);
    if (j) { if (!best || j.w * j.h > best.w * best.h) best = j; p = j.e; } else p += 3;
  }
  return best;
}

// ---- EXIF orientation from a TIFF structure (TIFF/DNG/NEF/CR2/ARW/ORF, CR3's CMT1, a JPEG's APP1) --
function tiffOrientation(b, o) {
  try {
    const le = b[o] === 0x49 && b[o + 1] === 0x49, be = b[o] === 0x4D && b[o + 1] === 0x4D; if (!le && !be) return 0;
    const u16 = x => le ? b.readUInt16LE(x) : b.readUInt16BE(x), u32 = x => le ? b.readUInt32LE(x) : b.readUInt32BE(x);
    if (u16(o + 2) !== 42) return 0;
    const ifd = o + u32(o + 4), n = u16(ifd);
    for (let i = 0; i < n && i < 500; i++) { const e = ifd + 2 + i * 12; if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 0; } }
  } catch (e) {}
  return 0;
}
function jpegExifOrientation(b, s, e) {                // orientation stored inside an embedded JPEG
  let p = s + 2;
  while (p < e - 4 && b[p] === 0xFF) { const m = b[p + 1], len = b.readUInt16BE(p + 2);
    if (m === 0xE1 && b.toString('latin1', p + 4, p + 10) === 'Exif\0\0') return tiffOrientation(b, p + 10) || -1;
    if (m === 0xDA) break; p += 2 + len; }
  return 0;                                            // 0 = no EXIF, -1 = EXIF without orientation
}
function fileOrientation(b) {
  let o = tiffOrientation(b, 0); if (o) return o;
  const c = b.indexOf('CMT1', 0, 'latin1');            // Canon CR3
  if (c > 0 && c < 1 << 20) { o = tiffOrientation(b, c + 4); if (o) return o; }
  return 0;
}
function withOrientation(jpg, o) {                     // add a tiny EXIF block so the browser turns the picture upright
  if (!o || o === 1 || jpegExifOrientation(jpg, 0, jpg.length) !== 0) return jpg;
  const t = Buffer.alloc(26);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4); t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(o, 18); t.writeUInt32LE(0, 22);
  const app = Buffer.concat([Buffer.from([0xFF, 0xE1, 0, 0]), Buffer.from('Exif\0\0', 'latin1'), t]);
  app.writeUInt16BE(app.length - 2, 2);
  return Buffer.concat([jpg.subarray(0, 2), app, jpg.subarray(2)]);
}

// ---- ffmpeg ----------------------------------------------------------------------
async function ffjpeg(FFM, input, w, stdinBuf) {
  try { return await ffrun(FFM, input, w, stdinBuf, true); }
  catch (e) {                                          // HEIC tile grids come out of a built-in filter graph: no -vf allowed
    if (!/complex filtergraph/i.test(e.full || e.message)) throw e;
    const full = await ffrun(FFM, input, 0, stdinBuf, false);
    return w ? ffrun(FFM, null, w, full, true) : full;
  }
}
function ffrun(FFM, input, w, stdinBuf, useVf) {
  return new Promise((resolve, reject) => {
    const vf = (w ? `scale='min(${w},iw)':'min(${w},ih)':force_original_aspect_ratio=decrease:flags=lanczos,` : '') + 'format=yuvj444p';
    const ff = cp.spawn(FFM, ['-nostdin', '-v', 'error', '-i', stdinBuf ? 'pipe:0' : input, '-frames:v', '1'].concat(useVf ? ['-vf', vf] : [], [ '-q:v', w ? '4' : '2', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']),
      {stdio: [stdinBuf ? 'pipe' : 'ignore', 'pipe', 'pipe']});
    const out = []; let err = '';
    ff.stdout.on('data', d => out.push(d)); ff.stderr.on('data', d => { err += d; });
    ff.on('error', e => reject(new Error('ffmpeg could not start (put ffmpeg in tools\\ffmpeg\\bin)')));
    ff.on('close', code => { const b = Buffer.concat(out); if (code === 0 && b.length) return resolve(b); const x = new Error((err.trim().split('\n').pop() || 'ffmpeg failed').slice(0, 300)); x.full = err; reject(x); });
    if (stdinBuf) { ff.stdin.on('error', () => {}); ff.stdin.end(stdinBuf); }
    ff._kill = () => ff.kill('SIGKILL');
  });
}

const MAX_SCAN = 400 * 1024 * 1024;
async function convert(FFM, f, w) {                    // -> {jpg, how}
  const st = await fs.promises.stat(f);
  if (st.size <= MAX_SCAN) {
    const b = await fs.promises.readFile(f), j = biggestJpeg(b);
    if (j && Math.max(j.w, j.h) >= 1200) {             // a real preview, not a postage stamp
      let o = jpegExifOrientation(b, j.s, j.e); if (o <= 0) o = fileOrientation(b);
      const inner = b.subarray(j.s, j.e);
      if (!w) return {jpg: withOrientation(Buffer.from(inner), o), how: `embedded ${j.w}x${j.h}`};
      return {jpg: withOrientation(await ffjpeg(FFM, null, w, inner), o), how: `embedded ${j.w}x${j.h}, scaled`};
    }
    const o = fileOrientation(b);
    try { return {jpg: withOrientation(await ffjpeg(FFM, f, w), o), how: 'ffmpeg'}; }
    catch (e) { if (j) return {jpg: Buffer.from(b.subarray(j.s, j.e)), how: `small embedded ${j.w}x${j.h} (${e.message})`}; throw e; }
  }
  return {jpg: await ffjpeg(FFM, f, w), how: 'ffmpeg'};
}
module.exports = {convert, biggestJpeg, fileOrientation};
