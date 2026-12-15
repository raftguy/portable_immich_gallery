/* video-player.js v1 - YouTube-style video player for the offline Immich gallery.
   No dependencies, no server needed (works from file://), also works in the Electron app.
   Icons are Material Design icons (Apache License 2.0).

   API (see INTEGRATION.md):
     const p = GalleryVideo.mount(container, ctx)   ->  { destroy(), seek(t, play), handleKey(e), play(), pause(), el, video, chapters }
     GalleryVideo.parseChapters(text, duration)     ->  [{t, end, title}]
     GalleryVideo.linkify(text, onSeek)             ->  DocumentFragment (timestamps + URLs become links)
     GalleryVideo.formatTime(seconds)               ->  "1:02:03"
*/
(function (root) {
  'use strict';

  /* ---------------- small helpers ---------------- */
  const P = {
    play: 'M8 5v14l11-7z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    replay: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    volHigh: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
    volLow: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z',
    mute: 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z',
    gear: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.48.48 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z',
    fs: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    fsExit: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
    pip: 'M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z',
    list: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    chevR: 'M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
    chevL: 'M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    check: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    speed: 'M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z',
    loop: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
    stab: 'M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14zM9 7h6v2H9zm0 4h6v2H9zm0 4h4v2H9z',
    rotate: 'M15.55 5.55L11 1v3.07C7.06 4.56 4 7.92 4 12s3.05 7.44 7 7.93v-2.02c-2.84-.48-5-2.94-5-5.91s2.16-5.43 5-5.91V10l4.55-4.45zM19.93 11a7.906 7.906 0 0 0-1.62-3.89l-1.42 1.42c.54.75.88 1.6 1.02 2.47h2.02zM13 17.9v2.02c1.39-.17 2.74-.71 3.9-1.61l-1.44-1.44c-.75.54-1.59.89-2.46 1.03zm3.89-2.42l1.42 1.41c.9-1.16 1.45-2.5 1.62-3.89h-2.02c-.14.87-.48 1.72-1.02 2.48z',
    rotL: 'M7.11 8.53L5.7 7.11C4.8 8.27 4.24 9.61 4.07 11h2.02c.14-.87.49-1.72 1.02-2.47zM6.09 13H4.07c.17 1.39.72 2.73 1.62 3.89l1.41-1.42c-.52-.75-.87-1.59-1.01-2.47zm1.01 5.32c1.16.9 2.51 1.44 3.9 1.61V17.9c-.87-.15-1.71-.49-2.46-1.03L7.1 18.32zM13 4.07V1L8.45 5.55 13 10V6.09c2.84.48 5 2.94 5 5.91s-2.16 5.43-5 5.91v2.02c3.95-.49 7-3.85 7-7.93s-3.05-7.44-7-7.93z',
    zoomOut: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zM7 9h5v1H7z',
    zoom: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zm.5-7H9v2H7v1h2v2h1v-2h2V9h-2z',
    aspect: 'M19 12h-2v3h-3v2h5v-5zM7 9h3V7H5v5h2V9zm14-6H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16.01H3V4.99h18v14.02z',
    tune: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z',
    fwd: 'M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z',
    rew: 'M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z'
  };
  const icon = (d, cls) => '<svg class="vp-i' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true"><path d="' + d + '"/></svg>';
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem('gvp:' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { v == null ? localStorage.removeItem('gvp:' + k) : localStorage.setItem('gvp:' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } }
  };

  function formatTime(s) {
    s = Math.max(0, Math.floor(+s || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }

  /* "1:23:45" | "12:34" | "0:05" -> seconds (NaN if invalid) */
  function parseTime(str) {
    const p = String(str).split(':').map(Number);
    if (p.length < 2 || p.length > 3 || p.some(isNaN)) return NaN;
    if (p[p.length - 1] >= 60 || (p.length === 3 && p[1] >= 60)) return NaN;
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  }

  const TS = '(?:\\d{1,2}:)?\\d{1,2}:\\d{2}';
  const RE_LEAD = new RegExp('^\\s*(?:[-*\\u2022>]\\s*)?[\\[(]?(' + TS + ')[\\])]?(?:\\s*[-\\u2013\\u2014:|.)]+)?\\s*(.*)$');

  /* Chapters from a description, YouTube style: one per line, "0:00 Intro", "1:23 - Cake", "[1:02:03] Gifts" (timestamp first on the line).
     If the first timestamp is after 0:00 an untitled segment is added in front. Needs at least 2 chapters in the end. */
  function parseChapters(text, duration) {
    if (!text) return [];
    const D = +duration || 0, out = [];
    String(text).split(/\r?\n/).forEach(line => {
      let m = line.match(RE_LEAD), t, title;
      if (m) { t = parseTime(m[1]); title = m[2]; }
      else return;
      if (isNaN(t) || (D && t >= D)) return;
      out.push({ t, title: String(title || '').trim() });
    });
    out.sort((a, b) => a.t - b.t);
    const ch = [];
    out.forEach(c => { if (!ch.length || c.t > ch[ch.length - 1].t) ch.push(c); });
    if (ch.length && ch[0].t > 0) ch.unshift({ t: 0, title: '' });
    if (ch.length < 2) return [];
    ch.forEach((c, i) => { c.end = i + 1 < ch.length ? ch[i + 1].t : (D || Infinity); });
    return ch;
  }

  /* Text -> DocumentFragment. Timestamps become links that call onSeek(seconds); http(s) URLs open in a new window. Newlines kept as <br>. */
  function linkify(text, onSeek) {
    const frag = document.createDocumentFragment();
    if (!text) return frag;
    const re = new RegExp('(https?:\\/\\/[^\\s<]+[^\\s<.,;:!?)\\]\'"])|(?<![\\d:])(' + TS + ')(?![\\d:])', 'g');
    String(text).split(/\r?\n/).forEach((line, li) => {
      if (li) frag.appendChild(document.createElement('br'));
      let last = 0, m;
      re.lastIndex = 0;
      while ((m = re.exec(line))) {
        if (m.index > last) frag.appendChild(document.createTextNode(line.slice(last, m.index)));
        const a = document.createElement('a');
        if (m[1]) { a.href = m[1]; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = m[1]; a.className = 'vp-link'; }
        else {
          const t = parseTime(m[2]);
          if (isNaN(t)) { frag.appendChild(document.createTextNode(m[0])); last = re.lastIndex; continue; }
          a.href = '#t=' + t; a.className = 'vp-ts'; a.textContent = m[2]; a.dataset.t = t;
          a.addEventListener('click', e => { e.preventDefault(); if (onSeek) onSeek(t); });
        }
        frag.appendChild(a);
        last = re.lastIndex;
      }
      if (last < line.length) frag.appendChild(document.createTextNode(line.slice(last)));
    });
    return frag;
  }

  /* The stylesheet is built into this file (between the CSS markers) so the player works even when
     video-player.css is missing or a server sends it with the wrong type. video-player.css is the editable copy. */
  const CSS = /*CSS-START*/"/* video-player.css v1 - styles for video-player.js (all classes start with .vp) */\n.vp{--vp-accent:#3ea6ff;--vp-ink:#fff;--vp-menu:rgba(28,28,28,.92);\n  position:relative;width:100%;height:100%;min-height:180px;background:#000;overflow:hidden;color:var(--vp-ink);\n  font:14px/1.3 \"Segoe UI\",Roboto,system-ui,sans-serif;line-height:1.3;user-select:none;-webkit-user-select:none;outline:none;\n  isolation:isolate;contain:layout}\n.vp *,.vp *::before,.vp *::after{box-sizing:border-box}\n.vp [hidden]{display:none!important}\n.vp-video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;display:block;max-width:none!important;max-height:none!important}\n.vp-i{width:24px;height:24px;fill:currentColor;display:block;flex:none}\n.vp-i.vp-sm{width:20px;height:20px}\n\n/* gradients behind controls */\n.vp-shade{position:absolute;inset:0;pointer-events:none;\n  background:linear-gradient(to top,rgba(0,0,0,.75) 0,rgba(0,0,0,.35) 90px,transparent 170px),linear-gradient(to bottom,rgba(0,0,0,.55) 0,transparent 80px);\n  transition:opacity .25s}\n.vp-top{position:absolute;left:0;right:0;top:0;padding:14px 18px;pointer-events:none;transition:opacity .25s}\n.vp-title{font-size:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 0 2px rgba(0,0,0,.6);opacity:0}\n.vp-fs .vp-title{opacity:1;font-size:20px}\n\n/* bottom chrome */\n.vp-bottom{position:absolute;left:0;right:0;bottom:0;padding:0 12px;transition:opacity .25s}\n.vp-idle .vp-bottom,.vp-idle .vp-shade,.vp-idle .vp-top{opacity:0;pointer-events:none}\n.vp-idle{cursor:none}\n.vp-bar{display:flex;align-items:center;justify-content:space-between;height:48px;gap:6px}\n.vp-l,.vp-r{display:flex;align-items:center;height:100%;min-width:0}\n.vp-l{flex:1 1 auto}\n.vp-btn{position:relative;display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;margin:0;border:0;border-radius:50%;\n  background:none;color:#fff;cursor:pointer;opacity:.92;flex:none}\n.vp-btn:hover{opacity:1}\n.vp-btn .vp-i{width:26px;height:26px;filter:drop-shadow(0 0 2px rgba(0,0,0,.4))}\n.vp-pp .vp-i{width:32px;height:32px}\n.vp-btn:focus-visible,.vp-chbtn:focus-visible,.vp-mi:focus-visible,.vp-ch:focus-visible{outline:2px solid var(--vp-accent);outline-offset:-2px}\n\n/* tooltips on control buttons */\n.vp-bar [data-tip]:hover::after{content:attr(data-tip);position:absolute;bottom:52px;left:50%;transform:translateX(-50%);white-space:nowrap;\n  background:rgba(28,28,28,.9);color:#fff;font-size:12.5px;font-weight:500;padding:5px 9px;border-radius:4px;pointer-events:none;z-index:5}\n.vp-r [data-tip]:last-child:hover::after{left:auto;right:0;transform:none}\n.vp-l .vp-pp[data-tip]:hover::after{left:0;transform:none}\n.vp-menu:not([hidden])~.vp-bottom .vp-set:hover::after{display:none}\n\n/* time + chapter name */\n.vp-time{padding:0 10px;font-size:13.5px;white-space:nowrap;font-variant-numeric:tabular-nums;text-shadow:0 0 2px rgba(0,0,0,.5)}\n.vp-sep,.vp-dur{opacity:.85}\n.vp-chbtn{position:relative;display:flex;align-items:center;gap:2px;min-width:0;max-width:45%;height:32px;padding:0 4px 0 0;border:0;background:none;color:#fff;\n  font:inherit;font-size:13.5px;cursor:pointer;opacity:.9}\n.vp-chbtn:hover{opacity:1}\n.vp-dot{padding:0 6px 0 0;opacity:.8}\n.vp-chname{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n\n/* volume */\n.vp-vol{display:flex;align-items:center;height:100%}\n.vp-vslider{width:0;height:100%;overflow:hidden;transition:width .2s,margin .2s;cursor:pointer;display:flex;align-items:center;touch-action:none;outline:none}\n.vp-vol:hover .vp-vslider,.vp-vslider:focus-visible,.vp-vdrag .vp-vslider{width:64px;margin-right:6px}\n.vp-vtrack{position:relative;width:52px;height:3px;margin:0 6px;background:rgba(255,255,255,.3);border-radius:2px}\n.vp-vfill{position:absolute;left:0;top:0;bottom:0;background:#fff;border-radius:2px}\n.vp-vknob{position:absolute;top:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff}\n\n/* settings badge (speed) */\n.vp-badge{position:absolute;top:6px;right:2px;background:var(--vp-accent);color:#000;font-size:9.5px;font-weight:700;padding:1px 3px;border-radius:2px;line-height:1.1}\n.vp-set .vp-i{transition:transform .25s}\n.vp-set.vp-spun .vp-i{transform:rotate(30deg)}\n\n/* progress bar with chapter segments */\n.vp-prog{position:relative;height:16px;margin-top:-6px;display:flex;align-items:center;cursor:pointer;touch-action:none;outline:none}\n.vp-segs{position:relative;display:flex;gap:2px;width:100%;height:5px;align-items:center}\n.vp-seg{position:relative;height:100%;flex-basis:0;display:flex;align-items:center;min-width:2px}\n.vp-seg-in{position:relative;width:100%;height:3px;background:rgba(255,255,255,.22);overflow:hidden;transition:height .1s}\n.vp-prog:hover .vp-seg-in,.vp-scrub .vp-seg-in{height:5px}\n.vp-has-ch .vp-prog:hover .vp-seg.vp-hover .vp-seg-in,.vp-has-ch.vp-scrub .vp-seg.vp-hover .vp-seg-in{height:8px}\n.vp-seg-buf,.vp-seg-hov,.vp-seg-play{position:absolute;inset:0;transform-origin:0 50%;transform:scaleX(0)}\n.vp-seg-buf{background:rgba(255,255,255,.35)}\n.vp-seg-hov{background:rgba(255,255,255,.45)}\n.vp-seg-play{background:var(--vp-accent)}\n.vp-knob{position:absolute;top:50%;width:13px;height:13px;margin:-6.5px 0 0 -6.5px;border-radius:50%;background:var(--vp-accent);\n  transform:scale(0);transition:transform .1s;pointer-events:none}\n.vp-prog:hover .vp-knob,.vp-scrub .vp-knob,.vp-prog:focus-visible .vp-knob{transform:scale(1)}\n.vp-prog:focus-visible .vp-segs{outline:2px solid var(--vp-accent);outline-offset:4px}\n.vp-live .vp-seg-buf{display:none}\n\n/* hover preview */\n.vp-tip{position:absolute;bottom:22px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;pointer-events:none;z-index:4}\n.vp-tip-frame{border:2px solid #fff;border-radius:6px;overflow:hidden;background:#111;margin-bottom:6px;box-shadow:0 2px 8px rgba(0,0,0,.5)}\n.vp-tip-frame video{width:100%;height:100%;object-fit:cover;display:block}\n.vp-tip-ch{font-size:13px;font-weight:600;max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 0 3px #000,0 0 6px #000}\n.vp-tip-t{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;background:rgba(0,0,0,.6);padding:2px 7px;border-radius:4px;margin-top:2px}\n\n/* centre feedback: play/pause flash, seek ripples, HUD, spinner, big play */\n.vp-bezel{position:absolute;left:50%;top:50%;width:64px;height:64px;margin:-32px 0 0 -32px;pointer-events:none;opacity:0}\n.vp-bezel>div{width:100%;height:100%;border-radius:50%;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center}\n.vp-bezel .vp-i{width:36px;height:36px}\n.vp-bezel.vp-on{animation:vp-bezel .55s ease-out forwards}\n@keyframes vp-bezel{0%{opacity:1;transform:scale(1)}100%{opacity:0;transform:scale(1.8)}}\n.vp-seekfx{position:absolute;top:0;bottom:0;width:32%;display:flex;align-items:center;justify-content:center;pointer-events:none;opacity:0;transition:opacity .2s}\n.vp-seekfx-l{left:0;border-radius:0 50% 50% 0/0 50% 50% 0}\n.vp-seekfx-r{right:0;border-radius:50% 0 0 50%/50% 0 0 50%}\n.vp-seekfx.vp-on{opacity:1;background:rgba(255,255,255,.07)}\n.vp-seekfx>div{display:flex;flex-direction:column;align-items:center;gap:8px;font-size:15px;font-weight:600;text-shadow:0 0 3px #000}\n.vp-tri{display:flex;gap:0}\n.vp-seekfx-l .vp-tri{transform:scaleX(-1)}\n.vp-tri i{width:0;height:0;border-style:solid;border-width:12px 0 12px 18px;border-color:transparent transparent transparent #fff;opacity:.25;\n  filter:drop-shadow(0 0 2px rgba(0,0,0,.6))}\n.vp-seekfx.vp-on .vp-tri i{animation:vp-tri .75s linear infinite}\n.vp-seekfx.vp-on .vp-tri i:nth-child(2){animation-delay:.25s}\n.vp-seekfx.vp-on .vp-tri i:nth-child(3){animation-delay:.5s}\n@keyframes vp-tri{0%,100%{opacity:.25}35%{opacity:1}}\n.vp-hud{position:absolute;top:12%;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.6);padding:8px 14px;border-radius:4px;font-size:17px;\n  font-weight:600;pointer-events:none;opacity:0;transition:opacity .2s;white-space:nowrap}\n.vp-hud.vp-on{opacity:1}\n.vp-spin{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;\n  border:4px solid rgba(255,255,255,.2);border-top-color:#fff;animation:vp-spin .9s linear infinite;pointer-events:none}\n@keyframes vp-spin{to{transform:rotate(360deg)}}\n.vp-big{position:absolute;left:50%;top:50%;width:72px;height:72px;margin:-36px 0 0 -36px;border-radius:50%;border:0;padding:0;\n  background:rgba(0,0,0,.55);color:#fff;cursor:pointer;display:none;align-items:center;justify-content:center;transition:background .15s}\n.vp-big:hover{background:var(--vp-accent);color:#000}\n.vp-big .vp-i{width:40px;height:40px}\n.vp-unstarted.vp-paused .vp-big{display:flex}\n.vp-msg{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:80%;text-align:center;background:rgba(0,0,0,.7);padding:14px 18px;border-radius:6px}\n.vp-failed .vp-bottom,.vp-failed .vp-big,.vp-failed .vp-shade{display:none}\n\n/* settings menu */\n.vp-menu{position:absolute;right:12px;bottom:60px;min-width:250px;max-height:calc(100% - 80px);overflow:auto;background:var(--vp-menu);\n  border-radius:12px;padding:8px 0;z-index:6;backdrop-filter:blur(8px);box-shadow:0 4px 16px rgba(0,0,0,.4)}\n.vp-mi{display:flex;align-items:center;gap:14px;width:100%;height:40px;padding:0 14px;border:0;background:none;color:#fff;font:inherit;font-size:14px;cursor:pointer;text-align:left}\n.vp-mi:hover{background:rgba(255,255,255,.1)}\n.vp-mi span{flex:1}\n.vp-mi em{font-style:normal;opacity:.85}\n.vp-mh{border-bottom:1px solid rgba(255,255,255,.15);margin-bottom:6px;font-weight:600}\n.vp-opt .vp-ck{visibility:hidden}\n.vp-opt.vp-on .vp-ck{visibility:visible}\n.vp-tog{position:relative;width:34px;height:14px;border-radius:7px;background:rgba(255,255,255,.3);flex:none}\n.vp-tog::after{content:\"\";position:absolute;top:-3px;left:-2px;width:20px;height:20px;border-radius:50%;background:#bbb;transition:left .15s,background .15s}\n.vp-tog.vp-on{background:color-mix(in srgb,var(--vp-accent) 55%,transparent)}\n.vp-tog.vp-on::after{left:16px;background:var(--vp-accent)}\n\n/* chapters panel */\n.vp-panel{position:absolute;right:0;top:0;bottom:64px;width:min(340px,70%);background:var(--vp-menu);z-index:5;display:flex;flex-direction:column;\n  border-radius:0 0 0 12px;backdrop-filter:blur(8px)}\n.vp-panel-h{display:flex;align-items:center;justify-content:space-between;padding:4px 4px 4px 16px;border-bottom:1px solid rgba(255,255,255,.15);font-size:16px}\n.vp-panel-list{overflow:auto;padding:6px 0;flex:1}\n.vp-ch{display:flex;align-items:baseline;gap:12px;width:100%;padding:10px 16px;border:0;background:none;color:#fff;font:inherit;text-align:left;cursor:pointer}\n.vp-ch:hover{background:rgba(255,255,255,.1)}\n.vp-ch.vp-on{background:rgba(255,255,255,.16)}\n.vp-ch-t{color:var(--vp-accent);font-variant-numeric:tabular-nums;font-size:13px;flex:none;min-width:44px}\n.vp-ch-n{flex:1}\n\n/* small players: drop less important bits */\n@container (max-width:480px){.vp-chbtn,.vp-pipb{display:none}}\n@media (max-width:520px){.vp-chbtn,.vp-pipb,.vp-zin,.vp-zout{display:none}.vp-btn{width:38px}.vp-time{padding:0 4px;font-size:12.5px}}\n\n/* timestamp + url links made by GalleryVideo.linkify (usable anywhere on the page) */\na.vp-ts{color:var(--acc,#8fb7c9);text-decoration:none;font-variant-numeric:tabular-nums;cursor:pointer}\na.vp-ts:hover{text-decoration:underline}\na.vp-link{color:var(--acc,#8fb7c9);word-break:break-all}\n\n/* zoom / size / enhance */\n.vp-zoomed .vp-video{cursor:grab}\n.vp-panning .vp-video{cursor:grabbing}\n.vp-zpill{position:absolute;top:auto;right:auto;bottom:66px;left:12px;background:rgba(0,0,0,.6);color:#fff;border:0;border-radius:14px;padding:5px 12px;font:inherit;font-size:13px;\n  cursor:pointer;z-index:3;transition:opacity .25s;white-space:pre}\n.vp-zpill:hover{background:rgba(0,0,0,.8)}\n.vp-idle .vp-zpill{opacity:0}\n.vp-enh-css .vp-video{filter:contrast(1.06) saturate(1.12)}\n.vp-glv{display:block}\n.vp-mnote{padding:8px 14px 4px;font-size:12px;opacity:.7;max-width:260px;line-height:1.35}\n.vp-mi em{white-space:nowrap}\n.vp-menu .vp-opt em{font-size:12px;opacity:.6}\n.vp-video{transition:none}\n.vp-ver{opacity:.45;font-size:11px;padding-top:6px}\n.vp-rotl,.vp-rotr{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:50%;margin-left:-6px}\n.vp-rotl:hover,.vp-rotr:hover{background:rgba(255,255,255,.15)}\n.vp-stabchip{border:1px solid rgba(255,255,255,.45);background:rgba(0,0,0,.35);color:#fff;font:inherit;font-size:12px;border-radius:12px;padding:2px 10px;margin-left:4px;cursor:pointer;white-space:nowrap;flex:none}\n.vp-stabchip.vp-on{border-color:var(--vp-accent);color:var(--vp-accent)}\n.vp-stabx{display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;margin-right:-6px}\n.vp-stabx:hover{background:rgba(255,255,255,.15)}\n.vp-mi.vp-two{height:auto;min-height:44px;padding-top:6px;padding-bottom:6px}\n.vp-mi span small{display:block;font-size:11.5px;opacity:.6;margin-top:1px}\n.vp-menu .vp-two em{font-size:12.5px;opacity:.8}\n"/*CSS-END*/;
  function injectCss() {
    // the built-in copy is the authority: switch off a separately linked (possibly older) video-player.css
    document.querySelectorAll('link[rel~="stylesheet"][href*="video-player.css"]').forEach(l => { l.disabled = true; });
    if (document.getElementById('gvp-style')) return;
    const st = document.createElement('style');
    st.id = 'gvp-style'; st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  const VERSION = '1.7.1';
  const STAB_STR = {
    jitter: ['Jitter only', 'small shakes, keeps your moves'],
    normal: ['Normal', 'steady handheld look'],
    strong: ['Strong', 'very smooth, like a gimbal'],
    tripod: ['Tripod', 'locked still; only if you stood still'],
    gyroflow: ['Gyroflow', 'uses the camera\'s motion sensor']
  };
  const CLEAN_OPT = {
    '60': ['Smooth motion', '60 fps, keeps every moment of motion'],
    '30': ['Film-like', '30 fps'],
    '60s': ['Smooth + stabilize', '60 fps, also steadies handheld shots']
  };
  const EDIT = {
    stabilize: { name: 'Stabilized', verb: 'Stabilizing', what: 'Stabilize', ready: 'Stabilized copy ready' },
    cleanup: { name: 'Cleaned up', verb: 'Cleaning up', what: 'Clean up', ready: 'Cleaned-up copy ready' }
  };
  // "45 s", "12 min", "2 h 5 min"
  function fmtLeft(s) {
    s = Math.round(s || 0);
    if (s < 60) return s <= 0 ? '' : s < 10 ? 'under 10 s' : Math.ceil(s / 5) * 5 + ' s';
    const m = Math.round(s / 60); if (m < 60) return m + ' min';
    const h = Math.floor(m / 60), x = m % 60; return h + ' h' + (x ? ' ' + x + ' min' : '');
  }
  const ZMIN = 0.1, ZMAX = 8;
  const SIZES = { fit: 'Fit to screen', x2: 'Up to 2x', native: 'Actual size' };
  const SIZE_HINT = { fit: 'fills the window', x2: 'less blur for small videos', native: '1 video pixel = 1 screen pixel' };
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let fsOwner = null;

  /* ---------------- the player ---------------- */
  function mount(container, ctx) {
    ctx = ctx || {};
    const asset = ctx.asset || {};
    const desc = ctx.description != null ? ctx.description : (asset.description || (asset.exifInfo && asset.exifInfo.description) || '');
    const resumeKey = ctx.resumeKey !== undefined ? ctx.resumeKey : asset.id;
    const sources = [ctx.src, ctx.fallbackSrc].filter(Boolean).filter((s, i, a) => a.indexOf(s) === i), origSources = sources.slice();
    let quietResume = false;
    const canLive = !!(ctx.server && typeof ctx.liveUrl === 'function');

    const el = document.createElement('div');
    el.className = 'vp vp-paused vp-unstarted';
    el.tabIndex = -1;
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', 'Video player');
    el.innerHTML =
      '<video class="vp-video" playsinline preload="auto"></video>' +
      '<div class="vp-shade"></div>' +
      '<div class="vp-spin" hidden></div>' +
      '<div class="vp-bezel"></div>' +
      '<div class="vp-seekfx vp-seekfx-l"><div><div class="vp-tri"><i></i><i></i><i></i></div><span></span></div></div>' +
      '<div class="vp-seekfx vp-seekfx-r"><div><div class="vp-tri"><i></i><i></i><i></i></div><span></span></div></div>' +
      '<div class="vp-hud"></div>' +
      '<button class="vp-zpill" hidden data-tip="Reset zoom"></button>' +
      '<button class="vp-big" aria-label="Play">' + icon(P.play) + '</button>' +
      '<div class="vp-msg" hidden></div>' +
      '<div class="vp-top"><div class="vp-title"></div></div>' +
      '<div class="vp-panel" hidden><div class="vp-panel-h"><b>Chapters</b><button class="vp-btn vp-panel-x" aria-label="Close chapters">' + icon(P.close) + '</button></div><div class="vp-panel-list"></div></div>' +
      '<div class="vp-menu" hidden></div>' +
      '<div class="vp-bottom">' +
        '<div class="vp-prog" role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0">' +
          '<div class="vp-segs"></div><div class="vp-knob"></div>' +
          '<div class="vp-tip" hidden><div class="vp-tip-frame" hidden></div><div class="vp-tip-ch"></div><div class="vp-tip-t"></div></div>' +
        '</div>' +
        '<div class="vp-bar">' +
          '<div class="vp-l">' +
            '<button class="vp-btn vp-pp" data-tip="Play (k)">' + icon(P.play) + '</button>' +
            '<div class="vp-vol"><button class="vp-btn vp-mute" data-tip="Mute (m)">' + icon(P.volHigh) + '</button>' +
              '<div class="vp-vslider" role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100"><div class="vp-vtrack"><div class="vp-vfill"></div><div class="vp-vknob"></div></div></div></div>' +
            '<div class="vp-time"><span class="vp-cur">0:00</span><span class="vp-sep"> / </span><span class="vp-dur">0:00</span></div>' +
            '<button class="vp-stabchip" hidden></button>' +
            '<button class="vp-chbtn" hidden data-tip="View chapters"><span class="vp-dot">•</span><span class="vp-chname"></span>' + icon(P.chevR, 'vp-sm') + '</button>' +
          '</div>' +
          '<div class="vp-r">' +
            '<button class="vp-btn vp-zout" data-tip="Zoom out (-)">' + icon(P.zoomOut) + '</button>' +
            '<button class="vp-btn vp-zin" data-tip="Zoom in (+)">' + icon(P.zoom) + '</button>' +
            '<button class="vp-btn vp-chlist" hidden data-tip="Chapters">' + icon(P.list) + '</button>' +
            '<button class="vp-btn vp-set" data-tip="Settings">' + icon(P.gear) + '<span class="vp-badge" hidden></span></button>' +
            '<button class="vp-btn vp-pipb" data-tip="Picture in picture">' + icon(P.pip) + '</button>' +
            '<button class="vp-btn vp-fsb" data-tip="Full screen (f)">' + icon(P.fs) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    injectCss();
    container.appendChild(el);
    // inline basics so the picture is centred and fitted even if the stylesheet somehow fails
    el.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;background:#000';
    el.querySelector('.vp-video').style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;transform-origin:50% 50%;will-change:transform';

    const q = s => el.querySelector(s);
    const v = q('.vp-video'), prog = q('.vp-prog'), segsEl = q('.vp-segs'), knob = q('.vp-knob'), tip = q('.vp-tip'),
      tipFrame = q('.vp-tip-frame'), tipCh = q('.vp-tip-ch'), tipT = q('.vp-tip-t'), ppBtn = q('.vp-pp'), muteBtn = q('.vp-mute'),
      vslider = q('.vp-vslider'), vfill = q('.vp-vfill'), vknob = q('.vp-vknob'), curEl = q('.vp-cur'), durEl = q('.vp-dur'),
      chBtn = q('.vp-chbtn'), chName = q('.vp-chname'), chList = q('.vp-chlist'), setBtn = q('.vp-set'), badge = q('.vp-badge'),
      pipBtn = q('.vp-pipb'), fsBtn = q('.vp-fsb'), menu = q('.vp-menu'), panel = q('.vp-panel'), panelList = q('.vp-panel-list'),
      bezel = q('.vp-bezel'), hud = q('.vp-hud'), spin = q('.vp-spin'), big = q('.vp-big'), msgEl = q('.vp-msg'),
      seekL = q('.vp-seekfx-l'), seekR = q('.vp-seekfx-r'), titleEl = q('.vp-title'), zpill = q('.vp-zpill'), stabChipEl = q('.vp-stabchip');

    const title = ctx.title != null ? ctx.title : (asset.file || asset.originalFileName || '');
    titleEl.textContent = title;
    if (ctx.poster || asset.preview) v.poster = ctx.poster || asset.preview;

    /* ---- state ---- */
    let dead = false, srcIdx = 0, live = false, liveBase = 0, liveDur = 0, chapters = [], curCh = -1;
    let scrubbing = false, scrubT = 0, wasPlaying = false, hoverT = null, idleTimer = 0, overControls = false;
    let lastSave = 0, resumeAt = 0, spinTimer = 0, menuView = 'main';
    let sizeMode = SIZES[store.get('size', 'fit')] ? store.get('size', 'fit') : 'fit', zoom = 1, panX = 0, panY = 0, panMoved = false;
    let enhance = !!store.get('enhance', false);
    let rot = (((+store.get('rot:' + resumeKey, 0) || 0) % 360) + 360) % 360;   // manual rotation, remembered per video
    const cleanups = [];
    const on = (t, ev, fn, o) => { t.addEventListener(ev, fn, o); cleanups.push(() => t.removeEventListener(ev, fn, o)); };

    /* ---- time model (normal file vs. server live stream) ---- */
    const getD = () => {
      if (live) return liveDur || +ctx.durationHint || 0;
      const d = v.duration;
      return isFinite(d) && d > 0 ? d : (+ctx.durationHint || 0);
    };
    const getT = () => scrubbing ? scrubT : (live ? liveBase : 0) + (v.currentTime || 0);
    function seekTo(t, andPlay) {
      const D = getD();
      t = clamp(t, 0, D ? Math.max(0, D - 0.05) : Infinity);
      if (live) { startLive(t, andPlay || !v.paused); }
      else {
        if (v.readyState === 0) { resumeAt = t; }
        else v.currentTime = t;
      }
      if (andPlay) playSafe();
      el.classList.remove('vp-ended');
      render();
    }

    /* ---- sources ---- */
    const autoplay = ctx.autoplay !== false;
    function setSource(url) { const go = autoplay || !v.paused; msgEl.hidden = true; v.src = url; v.load(); if (go) playSafe(); }
    function startLive(t, go) {
      live = true; liveBase = Math.max(0, Math.floor(t || 0));
      el.classList.add('vp-live');
      v.src = ctx.liveUrl(liveBase); v.load();
      if (go == null ? autoplay : go) playSafe();
    }
    function fail(reason) {
      if (dead) return; dead = true; showSpin(false);
      el.classList.add('vp-failed');
      const text = reason || 'This video could not be played.';
      if (typeof ctx.onError === 'function') ctx.onError(text);
      else { msgEl.textContent = text; msgEl.hidden = false; }
    }
    on(v, 'error', () => {
      if (dead) return;
      if (!live && srcIdx + 1 < sources.length) { srcIdx++; setSource(sources[srcIdx]); return; }
      if (!live && canLive) {
        if (ctx.probeUrl) fetch(ctx.probeUrl).then(r => r.json()).then(j => { liveDur = +j.duration || 0; render(); updateChapters(); }).catch(() => {});
        startLive(resumeAt || 0, autoplay || !v.paused); return;
      }
      fail(live ? 'This video could not be converted for playback.' : 'Your browser cannot play this video format.');
    });

    function playSafe() {
      const pr = v.play();
      if (pr && pr.catch) pr.catch(err => { if (err && err.name === 'NotAllowedError') { el.classList.add('vp-paused'); showControls(); } });
    }
    function togglePlay(fx) {
      if (dead) return;
      if (v.paused || v.ended) { if (v.ended && !live) v.currentTime = 0; playSafe(); if (fx) flash(P.play); }
      else { v.pause(); if (fx) flash(P.pause); }
    }

    /* ---- settings that persist ---- */
    v.volume = clamp(+store.get('volume', 1), 0, 1);
    v.muted = !!store.get('muted', false);
    v.playbackRate = SPEEDS.indexOf(+store.get('rate', 1)) >= 0 ? +store.get('rate', 1) : 1;
    v.defaultPlaybackRate = v.playbackRate;
    if (resumeKey) {
      const r = store.get('pos:' + resumeKey, 0);
      if (r > 5) resumeAt = r;
    }
    if (ctx.startTime) resumeAt = +ctx.startTime;

    /* ---- overlays ---- */
    let bezelT = 0;
    function flash(d) {
      bezel.innerHTML = '<div>' + icon(d) + '</div>';
      bezel.classList.remove('vp-on'); void bezel.offsetWidth; bezel.classList.add('vp-on');
      clearTimeout(bezelT); bezelT = setTimeout(() => bezel.classList.remove('vp-on'), 600);
    }
    let hudT = 0;
    function showHud(text) {
      hud.textContent = text; hud.classList.add('vp-on');
      clearTimeout(hudT); hudT = setTimeout(() => hud.classList.remove('vp-on'), 900);
    }
    const seekAcc = { l: 0, r: 0, tl: 0, tr: 0 };
    function seekFx(dir, secs) {
      const k = dir < 0 ? 'l' : 'r', box = dir < 0 ? seekL : seekR, other = dir < 0 ? seekR : seekL;
      other.classList.remove('vp-on'); seekAcc[dir < 0 ? 'r' : 'l'] = 0;
      seekAcc[k] += secs;
      box.querySelector('span').textContent = seekAcc[k] + ' seconds';
      box.classList.remove('vp-on'); void box.offsetWidth; box.classList.add('vp-on');
      clearTimeout(seekAcc['t' + k]);
      seekAcc['t' + k] = setTimeout(() => { box.classList.remove('vp-on'); seekAcc[k] = 0; }, 1000);
    }
    function skip(secs, fx) {
      seekTo(getT() + secs);
      if (fx) seekFx(Math.sign(secs), Math.abs(secs));
      showControls();
    }
    function showSpin(onOff) {
      clearTimeout(spinTimer);
      if (onOff) spinTimer = setTimeout(() => { spin.hidden = false; }, 350);
      else spin.hidden = true;
    }

    /* ---- controls auto-hide ---- */
    function showControls() {
      el.classList.remove('vp-idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!v.paused && !scrubbing && !overControls && menu.hidden && panel.hidden) el.classList.add('vp-idle');
      }, 2600);
    }
    on(el, 'pointermove', e => { if (e.pointerType !== 'touch') showControls(); });
    on(el, 'pointerleave', () => { if (!v.paused && menu.hidden && !scrubbing) { clearTimeout(idleTimer); el.classList.add('vp-idle'); } });
    const bottom = q('.vp-bottom');
    on(bottom, 'pointerenter', () => { overControls = true; });
    on(bottom, 'pointerleave', () => { overControls = false; });
    on(el, 'focusin', showControls);

    /* ---- progress bar ---- */
    function buildSegments() {
      const D = getD();
      const list = chapters.length && D ? chapters : [{ t: 0, end: D || 1 }];
      segsEl.innerHTML = '';
      list.forEach((c, i) => {
        const s = document.createElement('div');
        s.className = 'vp-seg';
        const end = Math.min(isFinite(c.end) ? c.end : D, D || c.end);
        s.style.flexGrow = String(Math.max(0.0001, end - c.t));
        s.dataset.i = i;
        s.innerHTML = '<div class="vp-seg-in"><div class="vp-seg-buf"></div><div class="vp-seg-hov"></div><div class="vp-seg-play"></div></div>';
        segsEl.appendChild(s);
      });
    }
    function segFill(cls, t) {
      const D = getD(), list = segsEl.children, ch = chapters.length && D ? chapters : [{ t: 0, end: D }];
      for (let i = 0; i < list.length; i++) {
        const c = ch[i]; if (!c) continue;
        const end = isFinite(c.end) ? Math.min(c.end, D) : D, len = end - c.t;
        const f = t == null || !len ? 0 : clamp((t - c.t) / len, 0, 1);
        list[i].querySelector(cls).style.transform = 'scaleX(' + f + ')';
      }
    }
    function bufferedEnd() {
      if (live) return getT();
      const b = v.buffered, t = v.currentTime;
      for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return b.end(i);
      return t;
    }
    function render() {
      const D = getD(), t = getT();
      curEl.textContent = formatTime(t);
      durEl.textContent = formatTime(D);
      knob.style.left = (D ? clamp(t / D, 0, 1) * 100 : 0) + '%';
      segFill('.vp-seg-play', t);
      segFill('.vp-seg-buf', bufferedEnd());
      segFill('.vp-seg-hov', hoverT);
      prog.setAttribute('aria-valuemax', Math.floor(D));
      prog.setAttribute('aria-valuenow', Math.floor(t));
      prog.setAttribute('aria-valuetext', formatTime(t) + ' of ' + formatTime(D));
      // current chapter
      let ci = -1;
      for (let i = 0; i < chapters.length; i++) if (t >= chapters[i].t) ci = i;
      if (ci !== curCh) {
        curCh = ci;
        const c = chapters[ci];
        chName.textContent = c ? (c.title || 'Chapter ' + (ci + 1)) : '';
        Array.from(panelList.children).forEach((n, i) => n.classList.toggle('vp-on', i === ci));
        if (c && typeof ctx.onChapterChange === 'function') ctx.onChapterChange(c, ci);
      }
    }
    function updateChapters(list) {
      chapters = list || parseChapters(desc, getD());
      const has = chapters.length > 0;
      chBtn.hidden = chList.hidden = !has;
      el.classList.toggle('vp-has-ch', has);
      panelList.innerHTML = '';
      chapters.forEach((c, i) => {
        const b = document.createElement('button');
        b.className = 'vp-ch';
        b.innerHTML = '<span class="vp-ch-t">' + formatTime(c.t) + '</span><span class="vp-ch-n">' + esc(c.title || 'Chapter ' + (i + 1)) + '</span>';
        b.onclick = () => { seekTo(c.t, true); };
        panelList.appendChild(b);
      });
      curCh = -2;
      buildSegments();
      render();
      if (typeof ctx.onChapters === 'function') ctx.onChapters(chapters.map(c => ({ t: c.t, title: c.title })));
    }

    const timeAt = clientX => {
      const r = prog.getBoundingClientRect();
      return clamp((clientX - r.left) / r.width, 0, 1) * getD();
    };
    let frameVid = null, frameBusy = false, framePending = null;
    function framePreview(t) {
      if (live || dead || !v.currentSrc || v.videoWidth === 0) return;
      if (!frameVid) {
        frameVid = document.createElement('video');
        frameVid.muted = true; frameVid.preload = 'auto'; frameVid.playsInline = true;
        frameVid.src = v.currentSrc;
        frameVid.addEventListener('seeked', () => {
          frameBusy = false;
          if (framePending != null) { const p = framePending; framePending = null; framePreview(p); }
        });
        frameVid.addEventListener('loadedmetadata', () => { frameBusy = false; if (framePending != null) { const p = framePending; framePending = null; framePreview(p); } });
        frameVid.addEventListener('error', () => { tipFrame.hidden = true; frameVid = null; });
        tipFrame.appendChild(frameVid);
        frameBusy = true; framePending = t; return;
      }
      if (frameBusy) { framePending = t; return; }
      frameBusy = true;
      if (frameVid.fastSeek) frameVid.fastSeek(t); else frameVid.currentTime = t;
    }
    function showTip(clientX) {
      const D = getD(); if (!D) return;
      const t = timeAt(clientX);
      hoverT = t;
      tipT.textContent = formatTime(t);
      let ci = -1; for (let i = 0; i < chapters.length; i++) if (t >= chapters[i].t) ci = i;
      tipCh.textContent = ci >= 0 ? (chapters[ci].title || '') : '';
      tipCh.hidden = !tipCh.textContent;
      Array.from(segsEl.children).forEach((s, i) => s.classList.toggle('vp-hover', i === ci || (!chapters.length && i === 0)));
      const canFrame = !live && v.videoWidth > 0;
      tipFrame.hidden = !canFrame;
      if (canFrame) {
        const w = 168, h = Math.round(w * v.videoHeight / v.videoWidth);
        tipFrame.style.width = w + 'px'; tipFrame.style.height = Math.min(h, 168) + 'px';
        framePreview(t);
      }
      tip.hidden = false;
      const pr = prog.getBoundingClientRect(), er = el.getBoundingClientRect(), tw = tip.offsetWidth;
      const x = clamp(clientX - pr.left, tw / 2 - (pr.left - er.left) + 4, (er.right - pr.left) - tw / 2 - 4);
      tip.style.left = x + 'px';
      segFill('.vp-seg-hov', hoverT);
    }
    function hideTip() {
      if (scrubbing) return;
      tip.hidden = true; hoverT = null; segFill('.vp-seg-hov', null);
      Array.from(segsEl.children).forEach(s => s.classList.remove('vp-hover'));
    }
    on(prog, 'pointermove', e => showTip(e.clientX));
    on(prog, 'pointerleave', hideTip);
    on(prog, 'pointerdown', e => {
      if (e.button !== 0 || !getD()) return;
      e.preventDefault();
      prog.setPointerCapture(e.pointerId);
      scrubbing = true; wasPlaying = !v.paused; el.classList.add('vp-scrub');
      scrubT = timeAt(e.clientX);
      if (!live) { v.pause(); v.currentTime = scrubT; }
      showTip(e.clientX); render();
    });
    on(prog, 'pointermove', e => {
      if (!scrubbing) return;
      scrubT = timeAt(e.clientX);
      if (!live) { if (v.fastSeek) v.fastSeek(scrubT); else v.currentTime = scrubT; }
      render();
    });
    const endScrub = e => {
      if (!scrubbing) return;
      scrubbing = false; el.classList.remove('vp-scrub');
      const t = scrubT;
      seekTo(t, wasPlaying);
      if (e.type === 'pointercancel' || e.pointerType === 'touch') hideTip();
      showControls();
    };
    on(prog, 'pointerup', endScrub);
    on(prog, 'pointercancel', endScrub);

    /* ---- volume ---- */
    function renderVol() {
      const vol = v.muted ? 0 : v.volume;
      vfill.style.width = (vol * 100) + '%';
      vknob.style.left = (vol * 100) + '%';
      vslider.setAttribute('aria-valuenow', Math.round(vol * 100));
      muteBtn.innerHTML = icon(vol === 0 ? P.mute : vol < 0.5 ? P.volLow : P.volHigh);
      muteBtn.dataset.tip = (vol === 0 ? 'Unmute' : 'Mute') + ' (m)';
    }
    function setVol(x, hudOn) {
      v.volume = clamp(Math.round(x * 100) / 100, 0, 1);
      v.muted = v.volume === 0;
      if (hudOn) showHud(Math.round(v.volume * 100) + '%');
    }
    function toggleMute() {
      if (v.muted || v.volume === 0) { v.muted = false; if (v.volume === 0) v.volume = 0.5; }
      else v.muted = true;
    }
    on(v, 'volumechange', () => { store.set('volume', v.volume); store.set('muted', v.muted); renderVol(); });
    on(muteBtn, 'click', toggleMute);
    let vdrag = false;
    const volAt = x => { const r = vslider.querySelector('.vp-vtrack').getBoundingClientRect(); return clamp((x - r.left) / r.width, 0, 1); };
    on(vslider, 'pointerdown', e => { vdrag = true; vslider.setPointerCapture(e.pointerId); setVol(volAt(e.clientX)); el.classList.add('vp-vdrag'); });
    on(vslider, 'pointermove', e => { if (vdrag) setVol(volAt(e.clientX)); });
    const vEnd = () => { vdrag = false; el.classList.remove('vp-vdrag'); };
    on(vslider, 'pointerup', vEnd); on(vslider, 'pointercancel', vEnd);
    on(vslider, 'wheel', e => { e.preventDefault(); setVol((v.muted ? 0 : v.volume) + (e.deltaY < 0 ? 0.05 : -0.05)); }, { passive: false });

    /* ---- buttons ---- */
    on(ppBtn, 'click', () => togglePlay(false));
    on(big, 'click', () => togglePlay(false));
    on(chBtn, 'click', () => togglePanel());
    on(chList, 'click', () => togglePanel());
    on(q('.vp-panel-x'), 'click', () => togglePanel(false));
    on(setBtn, 'click', e => { e.stopPropagation(); toggleMenu(); });
    on(fsBtn, 'click', toggleFs);
    if (!document.pictureInPictureEnabled || v.disablePictureInPicture) pipBtn.hidden = true;
    on(pipBtn, 'click', togglePip);

    function togglePanel(force) {
      const open = force != null ? force : panel.hidden;
      panel.hidden = !open;
      el.classList.toggle('vp-panel-open', open);
      if (open) { toggleMenu(false); const a = panelList.querySelector('.vp-on'); if (a) a.scrollIntoView({ block: 'nearest' }); }
      showControls();
    }

    /* ---- settings menu (speed, loop) ---- */
    const speedLabel = r => r === 1 ? 'Normal' : String(r);
    function drawMenu() {
      if (menuView === 'stab' || menuView === 'clean') {
        const kind = menuView === 'stab' ? 'stabilize' : 'cleanup', opts = kind === 'stabilize' ? STAB_STR : CLEAN_OPT, inf = edInfo || {};
        const est = (inf.est && inf.est[kind]) || {}, cur = kind === 'stabilize' ? store.get('stabStr', 'normal') : store.get('cleanOpt', '60');
        const keys = (kind === 'stabilize' ? Object.keys(opts) : ['60', '30', '60s']).filter(k => k !== 'gyroflow' || (inf.motion && inf.gyroflow));
        menu.innerHTML = '<button class="vp-mi vp-mh" data-a="back">' + icon(P.chevL) + '<span>' + (edRedo ? 'Redo ' + EDIT[kind].what.toLowerCase() : EDIT[kind].what) + '</span></button>' +
          keys.map(k => '<button class="vp-mi vp-opt vp-two' + (k === cur ? ' vp-on' : '') + '" data-ed="' + kind + ':' + k + '">' + icon(P.check, 'vp-ck') +
            '<span>' + opts[k][0] + '<small>' + opts[k][1] + '</small></span><em>' + (est[k] ? '~' + fmtLeft(est[k]) : '') + '</em></button>').join('') +
          (kind === 'stabilize' && inf.motion && !inf.gyroflow ? '<div class="vp-mnote">This video has motion sensor data. Get Gyroflow from Check for updates to stabilize it with that.</div>' : '') +
          '<div class="vp-mnote">' + (kind === 'stabilize' ? 'Makes a steadier copy' : 'Deinterlaces, removes tape noise and blockiness, and fixes the picture shape. Makes a copy') +
          ' in the background, saved next to the original as name' + (kind === 'stabilize' ? '_stabilized' : '_edited') + '.' +
          (inf.waiting ? ' It goes next in the queue.' : '') + '</div>';
      } else if (menuView === 'size') {
        menu.innerHTML = '<button class="vp-mi vp-mh" data-a="back">' + icon(P.chevL) + '<span>Size</span></button>' +
          Object.keys(SIZES).map(k => '<button class="vp-mi vp-opt' + (k === sizeMode ? ' vp-on' : '') + '" data-size="' + k + '">' + icon(P.check, 'vp-ck') + '<span>' + SIZES[k] + '</span><em>' + SIZE_HINT[k] + '</em></button>').join('') +
          '<div class="vp-mnote">Zoom from 10% to 800% with the mouse wheel, the zoom buttons or + and -. Drag to move around when zoomed in.</div>';
      } else if (menuView === 'speed') {
        menu.innerHTML = '<button class="vp-mi vp-mh" data-a="back">' + icon(P.chevL) + '<span>Playback speed</span></button>' +
          SPEEDS.map(r => '<button class="vp-mi vp-opt' + (r === v.playbackRate ? ' vp-on' : '') + '" data-r="' + r + '">' + icon(P.check, 'vp-ck') + '<span>' + speedLabel(r) + '</span></button>').join('');
      } else {
        menu.innerHTML =
          '<button class="vp-mi" data-a="speed">' + icon(P.speed) + '<span>Playback speed</span><em>' + speedLabel(v.playbackRate) + '</em>' + icon(P.chevR, 'vp-sm') + '</button>' +
          '<button class="vp-mi" data-a="loop" role="menuitemcheckbox" aria-checked="' + v.loop + '">' + icon(P.loop) + '<span>Loop</span><i class="vp-tog' + (v.loop ? ' vp-on' : '') + '"></i></button>' +
          '<button class="vp-mi" data-a="size">' + icon(P.aspect) + '<span>Size</span><em>' + SIZES[sizeMode] + '</em>' + icon(P.chevR, 'vp-sm') + '</button>' +
          '<button class="vp-mi" data-a="rot">' + icon(P.rotate) + '<span>Rotate</span><em>' + rot + '\u00b0</em><i class="vp-rotl" data-a="rotl" title="Rotate left ([)">' + icon(P.rotL, 'vp-sm') + '</i><i class="vp-rotr" data-a="rotr" title="Rotate right (R or ])">' + icon(P.rotate, 'vp-sm') + '</i></button>' +
          edRows() +
          '<button class="vp-mi" data-a="enh" role="menuitemcheckbox" aria-checked="' + enhance + '">' + icon(P.tune) + '<span>Enhance picture</span><i class="vp-tog' + (enhance ? ' vp-on' : '') + '"></i></button>' +
          (chapters.length ? '<button class="vp-mi" data-a="chapters">' + icon(P.list) + '<span>Chapters</span><em>' + chapters.length + '</em>' + icon(P.chevR, 'vp-sm') + '</button>' : '') +
          '<div class="vp-mnote vp-ver">Video player ' + VERSION + '</div>';
      }
    }
    function toggleMenu(force) {
      const open = force != null ? force : menu.hidden;
      if (open) { menuView = 'main'; drawMenu(); }
      menu.hidden = !open;
      setBtn.classList.toggle('vp-spun', open);
      showControls();
    }
    on(menu, 'click', e => {
      e.stopPropagation();
      const xb = e.target.closest('[data-x]'); if (xb) { edAction(xb.dataset.x, 'cancel'); return; }
      const ri = e.target.closest('[data-a=rotl],[data-a=rotr]');
      if (ri) { rotateBy(ri.dataset.a === 'rotl' ? -90 : 90); return; }
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.ed) {
        const [kind, opt] = b.dataset.ed.split(':');
        store.set(kind === 'stabilize' ? 'stabStr' : 'cleanOpt', opt);
        if (edRedo && showing === kind) showVer('', true);            // let go of the old copy so it can be replaced
        edAction(kind, 'start', '&strength=' + opt + '&top=1' + (edRedo ? '&redo=1' : ''));
        showHud(EDIT[kind].verb + ' in the background (' + (kind === 'stabilize' ? STAB_STR : CLEAN_OPT)[opt][0] + ')'); toggleMenu(false); return;
      }
      if (b.dataset.size) { setSize(b.dataset.size); menuView = 'main'; drawMenu(); return; }
      if (b.dataset.r) { setRate(+b.dataset.r); menuView = 'main'; drawMenu(); return; }
      const a = b.dataset.a;
      if (a === 'speed') { menuView = 'speed'; drawMenu(); }
      else if (a === 'back') { menuView = 'main'; drawMenu(); }
      else if (a === 'loop') { v.loop = !v.loop; drawMenu(); }
      else if (a === 'rot') { rotateBy(90); }
      else if (a === 'ed') {
        const k = b.dataset.k, j = ed[k];
        if (j && j.state === 'done') showVer(showing === k ? '' : k);
        else if (!j || j.state === 'none' || j.state === 'failed' || j.state === 'skipped') { edRedo = false; menuView = k === 'stabilize' ? 'stab' : 'clean'; drawMenu(); }
      }
      else if (a === 'edredo') { edRedo = true; menuView = b.dataset.k === 'stabilize' ? 'stab' : 'clean'; drawMenu(); }
      else if (a === 'jobs') { toggleMenu(false); window.open('/queue?path=' + encodeURIComponent(editPath), 'gallery-video-jobs'); }
      else if (a === 'size') { menuView = 'size'; drawMenu(); }
      else if (a === 'enh') { setEnhance(!enhance); drawMenu(); }
      else if (a === 'chapters') { toggleMenu(false); togglePanel(true); }
    });
    on(document, 'pointerdown', e => { if (!menu.hidden && !menu.contains(e.target) && !setBtn.contains(e.target)) toggleMenu(false); });
    function setRate(r) {
      r = clamp(r, 0.25, 2);
      v.playbackRate = r; v.defaultPlaybackRate = r;
      store.set('rate', r);
      badge.hidden = r === 1; badge.textContent = r + 'x';
      showHud(r + 'x');
    }
    badge.hidden = v.playbackRate === 1; badge.textContent = v.playbackRate + 'x';
    on(v, 'ratechange', () => { badge.hidden = v.playbackRate === 1; badge.textContent = v.playbackRate + 'x'; });

    /* ---- fullscreen / PiP ---- */
    const isFs = () => document.fullscreenElement === el;
    function toggleFs() {
      if (isFs()) document.exitFullscreen().catch(() => {});
      else if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    }
    function onFs() {
      const fs = isFs();
      el.classList.toggle('vp-fs', fs);
      fsBtn.innerHTML = icon(fs ? P.fsExit : P.fs);
      fsBtn.dataset.tip = (fs ? 'Exit full screen' : 'Full screen') + ' (f)';
      fsOwner = fs ? api : (fsOwner === api ? null : fsOwner);
    }
    on(document, 'fullscreenchange', onFs);
    function togglePip() {
      if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
      else if (v.requestPictureInPicture && v.readyState > 0) v.requestPictureInPicture().catch(() => {});
    }

    /* ---- clicks on the picture: click = play/pause, double click = fullscreen, double tap on a side = seek 10s ---- */
    /* click = play/pause (touch: show/hide controls); double click or tap on the left/right third = back/forward 10 s,
       and further clicks on that side keep adding 10 s (like YouTube's app); double click in the middle = full screen */
    let lastTap = 0, tapTimer = 0, lastPtr = 'mouse', seekUntil = 0, seekSide = 0;
    on(el, 'pointerdown', e => { lastPtr = e.pointerType; });
    on(el, 'click', e => {
      if (e.target !== v && e.target !== el) return;
      if (panMoved) { panMoved = false; return; }
      if (!menu.hidden) { toggleMenu(false); return; }
      if (dead) return;
      const now = Date.now(), r = el.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
      const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
      if (side && side === seekSide && now < seekUntil) { clearTimeout(tapTimer); lastTap = 0; skip(10 * side, true); seekUntil = now + 800; return; }
      if (now - lastTap < 300) {
        clearTimeout(tapTimer); lastTap = 0;
        if (side) { skip(10 * side, true); seekSide = side; seekUntil = now + 800; } else toggleFs();
        return;
      }
      lastTap = now; seekUntil = 0;
      const touch = lastPtr === 'touch';
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => {
        if (touch) { if (el.classList.contains('vp-idle') || v.paused) showControls(); else el.classList.add('vp-idle'); }
        else { togglePlay(true); showControls(); }
      }, 280);
    });
    on(el, 'dblclick', e => e.preventDefault());

    /* ---- video events ---- */
    on(v, 'loadedmetadata', () => {
      if (!live && resumeAt > 0) {
        const D = getD();
        if (D && resumeAt < D - 10) { v.currentTime = resumeAt; if (!ctx.startTime && !quietResume) showHud('Resumed at ' + formatTime(resumeAt)); }
        quietResume = false;
        resumeAt = 0;
      }
      if (live && ctx.probeUrl && !liveDur) fetch(ctx.probeUrl).then(r => r.json()).then(j => { liveDur = +j.duration || 0; updateChapters(); }).catch(() => {});
      updateChapters();
      if (!live && v.videoWidth === 0 && v.duration > 0) el.classList.add('vp-audio');
    });
    on(v, 'durationchange', () => { buildSegments(); render(); });
    on(v, 'play', () => { el.classList.remove('vp-paused', 'vp-ended', 'vp-unstarted'); setPP(); showControls(); });
    on(v, 'pause', () => { el.classList.add('vp-paused'); setPP(); showControls(); savePos(true); });
    on(v, 'ended', () => {
      el.classList.add('vp-ended', 'vp-paused'); setPP(); showControls();
      if (resumeKey) store.set('pos:' + resumeKey, null);
      if (typeof ctx.onEnded === 'function') ctx.onEnded();
    });
    on(v, 'timeupdate', () => { if (!scrubbing) render(); savePos(false); });
    on(v, 'progress', render);
    on(v, 'waiting', () => showSpin(true));
    on(v, 'seeking', () => showSpin(true));
    ['playing', 'seeked', 'canplay', 'pause', 'error'].forEach(ev => on(v, ev, () => showSpin(false)));
    on(v, 'playing', () => { msgEl.hidden = true; });
    function setPP() {
      const ended = el.classList.contains('vp-ended');
      ppBtn.innerHTML = icon(ended ? P.replay : v.paused ? P.play : P.pause);
      ppBtn.dataset.tip = (ended ? 'Replay' : v.paused ? 'Play' : 'Pause') + ' (k)';
      big.setAttribute('aria-label', v.paused ? 'Play' : 'Pause');
    }
    function savePos(force) {
      if (!resumeKey) return;
      const now = Date.now();
      if (!force && now - lastSave < 4000) return;
      lastSave = now;
      const t = getT(), D = getD();
      if (D < 60 || t < 10 || t > D - 15) store.set('pos:' + resumeKey, null);
      else store.set('pos:' + resumeKey, Math.floor(t));
    }

    /* ---- keyboard (YouTube layout). Returns true if the key was used. ---- */
    function handleKey(e) {
      if (dead && e.key !== 'Escape') return false;
      const tg = e.target;
      if (tg && tg !== el && !el.contains(tg) && (tg.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tg.tagName))) return false;
      if (e.altKey || e.metaKey) return false;
      const k = e.key, ctrl = e.ctrlKey;
      const D = getD();
      let used = true;
      if (ctrl) {
        if (k === 'ArrowLeft') prevChapter();
        else if (k === 'ArrowRight') nextChapter();
        else used = false;
        return used;
      }
      switch (k) {
        case ' ': case 'Spacebar':
          if (tg && tg.tagName === 'BUTTON' && el.contains(tg) && tg !== ppBtn) return false;
          togglePlay(true); break;
        case 'k': case 'K': togglePlay(true); break;
        case 'j': case 'J': skip(-10, true); break;
        case 'l': case 'L': skip(10, true); break;
        // Left / Right are left to the gallery (previous / next item); seek with J / L or double click the sides
        case 'ArrowUp': setVol((v.muted ? 0 : v.volume) + 0.05, true); showControls(); break;
        case 'ArrowDown': setVol((v.muted ? 0 : v.volume) - 0.05, true); showControls(); break;
        case 'm': case 'M': toggleMute(); showHud(v.muted ? 'Muted' : Math.round(v.volume * 100) + '%'); break;
        case 'f': case 'F': toggleFs(); break;
        case 'Home': seekTo(0); showControls(); break;
        case 'End': if (!D) return false; seekTo(D); showControls(); break;
        case ',': if (!v.paused || live) return false; v.currentTime = Math.max(0, v.currentTime - 1 / 30); render(); break;
        case '.': if (!v.paused || live) return false; v.currentTime = Math.min(D, v.currentTime + 1 / 30); render(); break;
        case 'r': case 'R': case ']': rotateBy(90); break;
        case '[': rotateBy(-90); break;
        case '+': case '=': zoomBy(1.25); break;
        case '-': case '_': zoomBy(1 / 1.25); break;
        case '<': setRate(SPEEDS[Math.max(0, SPEEDS.indexOf(v.playbackRate) - 1)] || 0.25); break;
        case '>': setRate(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(v.playbackRate) + 1)] || 2); break;
        case 'Escape':
          if (!menu.hidden) { toggleMenu(false); break; }
          if (!panel.hidden) { togglePanel(false); break; }
          return false;
        default:
          if (/^[0-9]$/.test(k) && D) { seekTo(D * (+k) / 10); showControls(); break; }
          used = false;
      }
      return used;
    }
    function prevChapter() {
      if (!chapters.length) return skip(-10, true);
      const t = getT();
      let i = curCh;
      if (i >= 0 && t - chapters[i].t < 3) i--;
      seekTo(chapters[Math.max(0, i)].t); showControls();
    }
    function nextChapter() {
      if (!chapters.length) return skip(10, true);
      const n = chapters[curCh + 1];
      if (n) { seekTo(n.t); showControls(); }
    }
    if (ctx.keyboard === 'global') {
      on(window, 'keydown', e => { if (handleKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    } else {
      // keys pressed while focus is inside the player still work if the host forgets to forward them
      on(el, 'keydown', e => { if (!e.defaultPrevented && handleKey(e)) { e.preventDefault(); e.stopPropagation(); } });
    }

    /* ---- go ---- */
    const api = {
      el, video: v,
      get chapters() { return chapters.map(c => ({ t: c.t, end: c.end, title: c.title })); },
      play: playSafe,
      pause: () => v.pause(),
      seek(t, andPlay) { seekTo(+t || 0, andPlay !== false); showControls(); },
      handleKey,
      zoomBy(f) { zoomBy(f); }, resetZoom() { resetZoom(); }, get zoom() { return zoom; },
      setChapters(list) { updateChapters((list || []).map(c => ({ t: +c.t, title: c.title || '' })).sort((a, b) => a.t - b.t).map((c, i, a) => (c.end = a[i + 1] ? a[i + 1].t : (getD() || Infinity), c))); },
      descriptionFragment() { return linkify(desc, t => api.seek(t)); },
      destroy() {
        if (api.destroyed) return; api.destroyed = true;
        savePos(true); dead = true;
        cleanups.forEach(f => f());
        [idleTimer, spinTimer, bezelT, hudT, tapTimer, seekAcc.tl, seekAcc.tr].forEach(clearTimeout);
        if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
        if (isFs()) document.exitFullscreen().catch(() => {});
        [v, frameVid].forEach(x => { if (x) { x.pause(); x.removeAttribute('src'); x.load(); } });
        el.remove();
      }
    };

    /* ---- size, zoom and pan ----
       The video element always stays fitted (object-fit: contain); zoom and pan are a single GPU transform,
       eased per animation frame towards a target so wheel steps glide instead of jumping. Nothing here
       reads layout during the animation (the box size comes from a ResizeObserver). */
    let boxW = 0, boxH = 0, zT = 1, z0 = 1, ax = 0, ay = 0, p0x = 0, p0y = 0, zRaf = 0, zLast = 0;
    let zoomedCls = false, pillTxt = '', tfTxt = '';
    function measure() { boxW = el.clientWidth; boxH = el.clientHeight; }
    function layout() {
      const W = boxW, H = boxH, vw = v.videoWidth, vh = v.videoHeight;
      if (!W || !H || !vw || !vh) return;
      const side = rot % 180 !== 0;                            // turned 90 or 270 degrees: width and height swap on screen
      const fitEl = Math.min(W / vw, H / vh);                  // how the element itself fits the picture (object-fit: contain)
      const fit = side ? Math.min(W / vh, H / vw) : fitEl;     // how the turned picture should fit
      const base = sizeMode === 'native' ? Math.min(fit, 1) : sizeMode === 'x2' ? Math.min(fit, 2) : fit;
      const sc = base * zoom, w = (side ? vh : vw) * sc, h = (side ? vw : vh) * sc;
      const mx = Math.max(0, (w - W) / 2), my = Math.max(0, (h - H) / 2);
      panX = clamp(panX, -mx, mx); panY = clamp(panY, -my, my);
      const tf = 'translate3d(' + panX.toFixed(2) + 'px,' + panY.toFixed(2) + 'px,0) rotate(' + rot + 'deg) scale(' + (sc / fitEl).toFixed(5) + ')';
      if (tf !== tfTxt) { tfTxt = tf; v.style.transform = tf; if (glc) glc.style.transform = tf; }
      const zc = zoom > 1.001 && (w > W + 1 || h > H + 1);
      if (zc !== zoomedCls) { zoomedCls = zc; el.classList.toggle('vp-zoomed', zc); }
      const pt = Math.abs(zT - 1) < 0.001 && Math.abs(zoom - 1) < 0.001 ? '' : 'Zoom ' + Math.round(zT * 100) + '%  ✕';
      if (pt !== pillTxt) { pillTxt = pt; zpill.hidden = !pt; zpill.textContent = pt; }
    }
    function zoomStep(now) {
      zRaf = 0;
      const dt = Math.min(64, Math.max(8, now - (zLast || now - 16))); zLast = now;
      const k = 1 - Math.exp(-dt / 28);                       // ~28 ms time constant: settles in about 0.1 s, like the photo zoom
      zoom = Math.abs(zT - zoom) < 0.0005 ? zT : zoom + (zT - zoom) * k;
      const r = zoom / z0;
      panX = ax - (ax - p0x) * r; panY = ay - (ay - p0y) * r;   // keeps the point under the pointer still
      if (zT <= 1 && zoom <= 1) { panX *= 0.7; panY *= 0.7; }
      layout();
      if (zoom !== zT || Math.abs(panX) > 0.05 && zT <= 1) zRaf = requestAnimationFrame(zoomStep); else zLast = 0;
    }
    function zoomTo(target, cx, cy, instant) {
      if (!boxW) measure();
      const r = el.getBoundingClientRect();
      ax = cx == null ? 0 : cx - r.left - r.width / 2; ay = cy == null ? 0 : cy - r.top - r.height / 2;
      z0 = zoom; p0x = panX; p0y = panY;
      zT = clamp(target, ZMIN, ZMAX);                          // 100% = the Size setting (normally fitted); below 100% shrinks it
      if (Math.abs(zT - 1) < 0.02) zT = 1;
      if (instant) { zoom = zT; if (zT <= 1) panX = panY = 0; layout(); return; }
      if (zRaf) return;
      zoomStep(performance.now());                             // first step right away, in this frame (no extra frame of lag)
    }
    function zoomBy(f, cx, cy) { zoomTo(zT * f, cx, cy); }
    function rotateBy(d) {
      rot = ((rot + d) % 360 + 360) % 360;
      if (resumeKey) store.set('rot:' + resumeKey, rot || null);
      // tell the page, so its thumbnails can turn too
      try { window.dispatchEvent(new CustomEvent('gallery-video-rotate', { detail: { id: asset.id, key: resumeKey, rotation: rot } })); } catch (e) { /* old browser */ }
      zoomTo(1, null, null, true); showHud(rot ? 'Rotated ' + rot + '\u00b0' : 'Not rotated'); showControls();
      if (!menu.hidden && menuView === 'main') drawMenu();
    }
    function setSize(k) {
      sizeMode = SIZES[k] ? k : 'fit'; store.set('size', sizeMode);
      zoomTo(1, null, null, true); showHud(SIZES[sizeMode]);
    }
    let wheelF = 1, wheelX = 0, wheelY = 0, wheelRaf = 0;
    on(el, 'wheel', e => {
      if (dead || !v.videoWidth || bottom.contains(e.target) || !menu.hidden || !panel.hidden) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;       // lines -> pixels
      wheelF *= Math.pow(1.0015, -clamp(dy, -200, 200));             // ~1.2x per mouse notch, fine steps on touchpads
      wheelX = e.clientX; wheelY = e.clientY;
      if (!wheelRaf) wheelRaf = requestAnimationFrame(() => { wheelRaf = 0; const f = wheelF; wheelF = 1; zoomBy(f, wheelX, wheelY); });
    }, { passive: false });
    cleanups.push(() => { cancelAnimationFrame(wheelRaf); cancelAnimationFrame(zRaf); });
    let panStart = null, panRaf = 0;
    on(el, 'pointerdown', e => {
      if (e.target !== v && e.target !== el) return;
      panMoved = false;
      if (e.button !== 0 || !zoomedCls) return;
      panStart = { x: e.clientX, y: e.clientY, px: panX, py: panY, id: e.pointerId };
    });
    on(window, 'pointermove', e => {
      if (!panStart || e.pointerId !== panStart.id) return;
      const dx = e.clientX - panStart.x, dy = e.clientY - panStart.y;
      if (!panMoved && Math.hypot(dx, dy) < 5) return;
      if (!panMoved) { panMoved = true; clearTimeout(tapTimer); el.classList.add('vp-panning'); cancelAnimationFrame(zRaf); zRaf = 0; zT = zoom; }
      panX = panStart.px + dx; panY = panStart.py + dy;
      if (!panRaf) panRaf = requestAnimationFrame(() => { panRaf = 0; layout(); });
    });
    const panEnd = () => { panStart = null; el.classList.remove('vp-panning'); };
    on(window, 'pointerup', panEnd); on(window, 'pointercancel', panEnd);
    const resetZoom = () => { zoomTo(1); showHud('Zoom 100%'); };
    on(zpill, 'click', resetZoom);
    on(q('.vp-zin'), 'click', () => { zoomBy(1.25); showHud('Zoom ' + Math.round(zT * 100) + '%'); });
    on(q('.vp-zout'), 'click', () => { zoomBy(1 / 1.25); showHud('Zoom ' + Math.round(zT * 100) + '%'); });
    on(v, 'loadedmetadata', () => { measure(); layout(); });
    on(v, 'resize', () => { measure(); layout(); });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(en => { const c = en[0].contentRect; boxW = c.width; boxH = c.height; layout(); });
      ro.observe(el); cleanups.push(() => ro.disconnect());
    } else on(window, 'resize', () => { measure(); layout(); });

    /* ---- "Enhance picture": sharpen + a little contrast and colour, drawn by the graphics card (WebGL).
       The canvas sits exactly over the video with the same transform, so zooming costs nothing extra.
       If WebGL isn't allowed (e.g. a page opened from file:// can't read video pixels) only the contrast/colour part is used (CSS). ---- */
    let glc = null, gl = null, glTex = null, glLoop = 0, glPx = null, glOn = false;
    function glStart() {
      if (glc || v.videoWidth > 2560) return !!glc;           // 4K phone video doesn't need it and costs the most
      try {
        glc = document.createElement('canvas');
        glc.className = 'vp-glv';
        glc.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;transform-origin:50% 50%;will-change:transform;pointer-events:none';
        gl = glc.getContext('webgl', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
        if (!gl) throw new Error('no webgl');
        const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
        const pr = gl.createProgram();
        gl.attachShader(pr, sh(gl.VERTEX_SHADER, 'attribute vec2 p;varying vec2 uv;void main(){uv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}'));
        gl.attachShader(pr, sh(gl.FRAGMENT_SHADER,
          'precision mediump float;uniform sampler2D t;uniform vec2 px;varying vec2 uv;void main(){' +
          'vec3 c=texture2D(t,uv).rgb;vec3 n=texture2D(t,uv+vec2(px.x,0.)).rgb+texture2D(t,uv-vec2(px.x,0.)).rgb+texture2D(t,uv+vec2(0.,px.y)).rgb+texture2D(t,uv-vec2(0.,px.y)).rgb;' +
          'vec3 s=c+(c*4.-n)*.3;s=(s-.5)*1.06+.5;float l=dot(s,vec3(.299,.587,.114));s=mix(vec3(l),s,1.12);gl_FragColor=vec4(clamp(s,0.,1.),1.);}'));
        gl.linkProgram(pr);
        if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error('shader');
        gl.useProgram(pr);
        const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        glTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, glTex);
        [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(k => gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        glPx = gl.getUniformLocation(pr, 'px');
        v.insertAdjacentElement('afterend', glc);
        glc.style.transform = tfTxt;
        if (!glDraw()) throw new Error('video pixels not readable');
        glOn = true; glSchedule();
        return true;
      } catch (err) { glStop(); return false; }
    }
    function glDraw() {
      if (!gl || !v.videoWidth || v.readyState < 2) return true;
      if (glc.width !== v.videoWidth || glc.height !== v.videoHeight) {
        glc.width = v.videoWidth; glc.height = v.videoHeight; gl.viewport(0, 0, glc.width, glc.height);
        gl.uniform2f(glPx, 1 / glc.width, 1 / glc.height);
      }
      try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, v); } catch (e) { return false; }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    }
    function glSchedule() {
      if (!glOn) return;
      const next = () => { glLoop = 0; if (!glOn) return; if (!glDraw()) { glStop(); el.classList.add('vp-enh-css'); return; } glSchedule(); };
      glLoop = v.requestVideoFrameCallback ? v.requestVideoFrameCallback(next) : requestAnimationFrame(next);
    }
    function glStop() {
      glOn = false;
      if (glLoop) { v.cancelVideoFrameCallback ? v.cancelVideoFrameCallback(glLoop) : cancelAnimationFrame(glLoop); glLoop = 0; }
      if (gl) { const x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); }
      if (glc) glc.remove();
      glc = gl = glTex = null;
    }
    ['seeked', 'loadeddata', 'pause'].forEach(ev => on(v, ev, () => { if (glOn) glDraw(); }));
    on(v, 'loadedmetadata', () => { if (enhance && !glc) applyEnhance(); });
    cleanups.push(glStop);
    function applyEnhance() {
      el.classList.remove('vp-enh-css');
      if (!enhance) { glStop(); return; }
      if (!v.videoWidth) return;                               // runs again on loadedmetadata
      if (!glStart()) el.classList.add('vp-enh-css');
    }
    function setEnhance(onOff) {
      enhance = !!onOff; store.set('enhance', enhance);
      el.classList.toggle('vp-enh', enhance);
      applyEnhance();
    }
    if (enhance) setEnhance(true);

    renderVol(); setPP(); buildSegments(); updateChapters();
    function startOriginal() {
      live = false; liveBase = 0; el.classList.remove('vp-live', 'vp-failed'); dead = false; srcIdx = 0;
      sources.length = 0; origSources.forEach(x => sources.push(x));
      // preferLive (server + a format browsers can't play): still use a ready-made MP4 copy if there is one, else stream at once
      if (ctx.preferLive && canLive && ctx.src && ctx.src !== ctx.fallbackSrc && /\.(mp4|m4v|webm)([?#]|$)/i.test(ctx.src)) { sources.length = 0; sources.push(ctx.src); setSource(ctx.src); }
      else if (ctx.preferLive && canLive) { if (ctx.probeUrl) fetch(ctx.probeUrl).then(r => r.json()).then(j => { liveDur = +j.duration || 0; updateChapters(); }).catch(() => {}); startLive(resumeAt); }
      else if (sources.length) setSource(sources[0]);
      else if (canLive) { if (ctx.probeUrl) fetch(ctx.probeUrl).then(r => r.json()).then(j => { liveDur = +j.duration || 0; updateChapters(); }).catch(() => {}); startLive(resumeAt); }
      else fail('No video file was found for this item.');
    }

    /* ---- Stabilize / Clean up (app only): copies made in the background by the app (stabilize.js), queued one at a time,
       shown with an Original / Stabilized / Cleaned up switch. The Video jobs page (/queue) adds many at once. ---- */
    const editPath = ctx.server && asset.path && !/_(stabilized|edited)\.[^./]+$/i.test(asset.path) ? asset.path : '';
    const encPath = rel => rel.split('/').map(encodeURIComponent).join('/');
    let ed = { stabilize: null, cleanup: null }, edInfo = null, edPoll = 0, showing = '', edRedo = false;
    const busy = j => !!j && (j.state === 'running' || j.state === 'queued');
    const isDone = k => !!ed[k] && ed[k].state === 'done';
    // which version to show: what was picked for this video last time, else the newest kind of copy there is
    function verPref() {
      const p = store.get('ver:' + resumeKey, null);
      if (p === '' || (p && isDone(p))) return p;
      if (store.get('stab:' + resumeKey, true) === false) return '';      // switched off in 1.6
      return isDone('cleanup') ? 'cleanup' : isDone('stabilize') ? 'stabilize' : '';
    }
    function edSet(inf) {
      const was = { stabilize: ed.stabilize && ed.stabilize.state, cleanup: ed.cleanup && ed.cleanup.state };
      if (inf && inf.jobs) { edInfo = inf; ed = inf.jobs; }
      clearTimeout(edPoll);
      if ((busy(ed.stabilize) || busy(ed.cleanup)) && !api.destroyed) edPoll = setTimeout(edRefresh, 1500);
      Object.keys(EDIT).forEach(k => {
        if (isDone(k) && was[k] && was[k] !== 'done') { showHud(EDIT[k].ready); if (store.get('ver:' + resumeKey, null) !== '' && store.get('stab:' + resumeKey, true) !== false) showVer(k, true); }
      });
      edChip();
      if (!menu.hidden && (menuView === 'main' || menuView === 'stab' || menuView === 'clean')) drawMenu();
    }
    function edRefresh() {
      if (!editPath) return Promise.resolve();
      return fetch('/api/stabilize/info?path=' + encodeURIComponent(editPath)).then(r => r.ok ? r.json() : null).then(edSet).catch(() => edSet(null));
    }
    function edAction(kind, what, extra) {
      fetch('/api/stabilize/' + what + '?kind=' + kind + '&path=' + encodeURIComponent(editPath) + (extra || ''), { method: 'POST' })
        .then(r => r.ok ? r.json() : null).then(st => { if (st) { ed[kind] = st; } return edRefresh(); }).catch(() => {});
    }
    const progText = j => j.state === 'queued' ? 'Waiting' + (j.position > 1 ? ' (' + (j.position - 1) + ' ahead)' : '') + (j.est ? ' · ~' + fmtLeft(j.est) : '') :
      Math.round(j.progress * 100) + '%' + (j.left ? ' · ' + fmtLeft(j.left) + ' left' : '');
    function edRows() {
      if (!editPath || !edInfo) return '';
      const row = k => {
        const j = ed[k]; if (!j) return '';
        if (k === 'cleanup' && !edInfo.cleanup && j.state === 'none') return '';
        const ic = icon(k === 'stabilize' ? P.stab : P.tune), title = k === 'stabilize' ? 'Stabilize' : 'Clean up old video';
        return '<button class="vp-mi" data-a="ed" data-k="' + k + '">' + ic + '<span>' + title + '</span>' +
          (j.state === 'done' ? '<em>' + (showing === k ? 'On' : 'Off') + '</em><i class="vp-tog' + (showing === k ? ' vp-on' : '') + '"></i>' :
           busy(j) ? '<em>' + progText(j) + '</em><i class="vp-stabx" data-x="' + k + '" title="Stop">' + icon(P.close, 'vp-sm') + '</i>' :
           j.state === 'failed' ? '<em>Failed, try again</em>' + icon(P.chevR, 'vp-sm') :
           j.state === 'skipped' ? '<em>Skipped</em>' + icon(P.chevR, 'vp-sm') :
           '<em>' + (k === 'stabilize' ? 'Make a steady copy' : 'Make a cleaner copy') + '</em>' + icon(P.chevR, 'vp-sm')) + '</button>' +
          (j.state === 'done' ? '<button class="vp-mi" data-a="edredo" data-k="' + k + '">' + ic + '<span>Redo ' + (k === 'stabilize' ? 'stabilize' : 'clean up') + '</span><em>' +
            (((k === 'stabilize' ? STAB_STR : CLEAN_OPT)[j.strength] || [''])[0]) + '</em>' + icon(P.chevR, 'vp-sm') + '</button>' : '');
      };
      return row('stabilize') + row('cleanup') +
        '<button class="vp-mi" data-a="jobs">' + icon(P.list) + '<span>Video jobs</span><em>' + (edInfo.waiting ? edInfo.waiting + ' in queue' : 'queue many') + '</em>' + icon(P.chevR, 'vp-sm') + '</button>';
    }
    function edChip() {
      const c = stabChipEl, k = busy(ed.stabilize) ? 'stabilize' : busy(ed.cleanup) ? 'cleanup' : '';
      const fail = ['stabilize', 'cleanup'].find(x => ed[x] && ed[x].state === 'failed');
      const any = isDone('stabilize') || isDone('cleanup');
      c.classList.toggle('vp-on', !!showing && !k);
      if (k) { const j = ed[k]; c.textContent = (j.state === 'queued' ? EDIT[k].what + ': waiting' : EDIT[k].verb + ' ' + progText(j)); c.dataset.tip = 'Settings > ' + EDIT[k].what + ' (time left is an estimate)'; }
      else if (any) { c.textContent = showing ? EDIT[showing].name : 'Original'; c.dataset.tip = 'Switch between the original and the ' + ['stabilize', 'cleanup'].filter(isDone).map(x => EDIT[x].name.toLowerCase()).join(' and ') + ' cop' + (isDone('stabilize') && isDone('cleanup') ? 'ies' : 'y'); }
      else if (fail) { c.textContent = EDIT[fail].what + ' failed'; c.dataset.tip = ed[fail].error || ''; }
      else { c.hidden = true; return; }
      c.hidden = false;
    }
    function showVer(k, keepPref) {
      k = k || '';
      if (k && !isDone(k)) return;
      const t = getT(), playing = !v.paused || (v.readyState === 0 && autoplay);
      showing = k; if (!keepPref) store.set('ver:' + resumeKey, k);
      if (frameVid) { frameVid.remove(); frameVid = null; }
      resumeAt = t; quietResume = true;
      if (k) {
        live = false; liveBase = 0; el.classList.remove('vp-live', 'vp-failed'); dead = false;
        sources.length = 0; sources.push(encPath(ed[k].out) + '?v=' + Date.now()); origSources.forEach(x => sources.push(x)); srcIdx = 0;
        msgEl.hidden = true; v.src = sources[0]; v.load(); if (playing) playSafe();
      } else { startOriginal(); if (!playing) v.pause(); }
      edChip();
      if (!menu.hidden && menuView === 'main') drawMenu();
    }
    on(stabChipEl, 'click', () => {
      const vers = [''].concat(['stabilize', 'cleanup'].filter(isDone));
      if (vers.length > 1 && !busy(ed.stabilize) && !busy(ed.cleanup)) showVer(vers[(vers.indexOf(showing) + 1) % vers.length]); else toggleMenu(true);
    });
    cleanups.push(() => clearTimeout(edPoll));

    if (editPath) {
      // ask the app whether a copy exists before loading, so the right file loads once (gives up waiting after 0.8 s)
      let started = false;
      const go = () => {
        if (started || api.destroyed) return; started = true;
        const k = verPref();
        if (k) { showing = k; sources.length = 0; sources.push(encPath(ed[k].out) + '?v=' + Date.now()); origSources.forEach(x => sources.push(x)); setSource(sources[0]); edChip(); }
        else startOriginal();
      };
      edRefresh().then(go); setTimeout(go, 800);
    } else startOriginal();
    showControls();
    return api;
  }

  /* the rotation picked in the player for a video (0, 90, 180 or 270), for thumbnails and previews */
  const rotation = id => ((((+store.get('rot:' + id, 0)) || 0) % 360) + 360) % 360;
  root.GalleryVideo = { mount, parseChapters, linkify, formatTime, parseTime, rotation, version: VERSION };
})(window);
