# Video player: how to plug it into the gallery

Files: `video-player.js` and `video-player.css`. Copy both into the drive's `gallery/` folder next to `data.js`. No server is needed; it works from `file://` and inside the Electron app. `demo.html` (same folder) lets you try it on any video file on your computer.

## Load it

```html
<script src="gallery/video-player.js"></script>
```

The stylesheet is built into the .js (it injects it), so `video-player.css` is optional and is only the editable copy. After editing the .css, paste it into the `/*CSS-START*/.../*CSS-END*/` string in the .js.

## Mount a video

```js
const p = GalleryVideo.mount(container, {
  asset,                 // manifest asset (id is used to remember where you stopped watching)
  src,                   // first URL to try (playback copy or original)
  fallbackSrc,           // tried if src fails ('' for none)
  server,                // true when the app or node server is running
  preferLive,            // true: start with the ffmpeg stream straight away (mkv/avi/wmv/mts...)
  liveUrl: t => url,     // ffmpeg stream starting at t seconds (server only)
  probeUrl,              // URL returning {duration} (server only)
  description,           // asset description; chapter lines become seek bar chapters
  durationHint,          // seconds from the manifest, or 0
  onError: msg => {},    // nothing could play: show the Open in VLC fallback
  onChapters: list => {},// [{t, title}] once parsed (empty list if none)
  // optional: title, poster, autoplay (default true), startTime, onEnded, onChapterChange(ch, index),
  //           keyboard: 'global' to have the player listen on window itself instead of the host calling handleKey
});
```

`container` should be an empty element with a real size (for example `position:absolute; inset:0` inside the viewer stage). The player fills it; the video is letterboxed with `object-fit: contain`. Do not put it inside an element that has a CSS `transform` (the photo zoom/rotate wrapper), or full screen and the hover preview will be offset.

Source order: `src`, then `fallbackSrc`, then (if `server`) the live stream, then `onError(msg)`. With `preferLive` the live stream is used first, unless `src` is an .mp4/.webm copy (for example gallery/playback/...mp4 made by "Make better video copies.bat"): that is tried first and the stream is used if it is missing.

Returned object:

| member | what it does |
|---|---|
| `destroy()` | stops playback, frees the file, removes the player. Call before showing another item or closing. |
| `seek(t, play = true)` | jump to `t` seconds (used by timestamp links in the info panel) |
| `handleKey(e)` | returns `true` if it used the key; then call `e.preventDefault()` and skip your own handling |
| `play()`, `pause()`, `video`, `el`, `chapters` | the obvious |
| `descriptionFragment()` | the description as a DocumentFragment with clickable timestamps and links |

## Keys (YouTube layout)

Used by the player (returns true): R or ] rotate right, [ rotate left, + / - zoom (10% to 800%), Space or K play/pause, J / L back/forward 10 s, Up / Down volume, M mute, F full screen, 0 to 9 jump to 0% to 90%, Home / End, `,` and `.` step one frame while paused, `<` and `>` speed, Ctrl+Left / Ctrl+Right previous/next chapter, Escape only when the settings menu or chapter list is open.

Not used (returns false), so the gallery keeps them: Left / Right (previous / next item), Escape (close viewer), I (info panel), Shift+N / Shift+P (suggested for next/previous item, like YouTube), H, S and everything else.

## Helpers

- `GalleryVideo.parseChapters(text, duration)` returns `[{t, end, title}]`. A chapter is a line that starts with a timestamp: `0:00 Intro`, `1:23 - Cake`, `[1:02:03] Gifts`, `• 4:10 Speeches`. If the first one is after 0:00, an untitled chapter is added at the start. Fewer than 2 chapters means no chapters.
- `GalleryVideo.linkify(text, t => p.seek(t))` turns any timestamp in the text into a link that jumps the video, and http(s) URLs into links. Line breaks are kept.
- `GalleryVideo.formatTime(s)`, `GalleryVideo.parseTime('1:02:03')`.

## Remembered between visits (localStorage, keys start with `gvp:`)

Volume, mute and playback speed. Watch position for videos longer than a minute (it resumes and shows "Resumed at 2:31"; cleared when the video ends).

## What is in the player

Play/pause, replay at the end, volume with slider (scroll wheel works on it), current time / length, current chapter name (click for the chapter list), seek bar split into chapter segments with buffered range, drag to scrub, hover preview showing the frame, time and chapter name, settings menu with playback speed (0.25x to 2x) and loop, picture in picture, full screen, double click for full screen, click to play/pause with a centre flash, "10 seconds" ripples on skips, volume/speed readout, loading spinner, controls hide after about 2.5 s while playing. On touch screens: tap shows controls, double tap the left or right side to skip 10 s.

## Size, zoom and picture

- Settings > Size: **Fit to screen** (default), **Up to 2x** (never enlarges past twice the video's own size, so low resolution video stays sharper), **Actual size**. Remembered.
- Mouse wheel over the video zooms around the pointer, as do the zoom buttons in the control bar and + / -. Range 10% to 800%, where 100% is the Size setting (normally fitted). Below 100% the video shrinks in the middle of the screen. Drag to move around when zoomed in; the "Zoom 41% x" pill resets it. Zoom is a GPU transform eased per animation frame (about 70 ms) and anchored under the pointer; nothing reads layout while it animates.
- Clicks: click = play/pause, double click (or double tap) on the left or right third = back/forward 10 s with the stacking "10 seconds" animation, and further clicks on that side keep adding 10 s; double click in the middle = full screen.
- The script switches off any linked video-player.css and uses its built-in copy, so an old .css on the drive can't break it.
- Settings > Enhance picture: light sharpening plus a little contrast and colour, drawn on the graphics card with WebGL on a canvas that sits over the video and gets the same zoom transform, so it costs the same at any zoom. Not used for video wider than 2560 px. If the page can't read the video's pixels (opened from file://), only the contrast/colour part is applied, with CSS. Remembered.

## Tape video (Digital8 / MiniDV)

`tape-copies/Make better video copies.bat` + `make-video-copies.ps1` go in the drive's top folder (next to START HERE.html). They make MP4 copies in `gallery/playback/...` of every video browsers can't play. Tape video (DV or anything interlaced) is deinterlaced to 60 frames per second, cropped of the black side bars and bottom-edge tape noise, lightly denoised, scaled to the correct 4:3 shape at 720 lines and gently sharpened. Originals are not touched; reruns skip finished files. Needs ffmpeg in tools\ffmpeg\bin.

## Rotation

The player follows the rotation stored in the video file (Chrome/Electron apply it, the live ffmpeg stream keeps or applies it; checked for .mp4, .mov, the stream-copied live stream and the transcoded live stream). For files whose stored rotation is wrong, gear menu > Rotate (or R / ] and [) turns the video in 90 degree steps. It is remembered per video (localStorage `gvp:rot:<asset id>`), fits the turned picture to the window, and works with zoom and Enhance.

## Stabilize (app / server only)

Needs `stabilize.js` next to `server.js` (in the app's app.asar and, for the node server, in tools/server/). Gear menu > Stabilize > pick a strength (Jitter only / Normal / Strong / Tripod) starts a background job; "Redo stabilize" replaces an existing copy with another strength. Detection uses shakiness=8, accuracy=15, stepsize=4, mincontrast=0.2; the transform uses gaussian path smoothing (6/20/45 frames each side, or tripod lock) with adaptive zoom (optzoom=2). It is a background job in the app (ffmpeg vidstab two-pass, or deshake if vidstab is missing; one job at a time, others wait in a queue). Progress shows in a chip next to the time. The copy is saved next to the original as `<name>_stabilized.<ext>` (.mov/.mp4/.m4v keep their extension, other formats become .mp4), H.264 crf 18 + AAC, with the original's metadata (creation date, location, make/model and other container tags) and file modified date copied, ready to upload to Immich. When it is done the player switches to it; the chip (Stabilized / Original) or the menu toggle switches back and forth, remembered per video. Original files are never changed. Endpoints: GET /api/stabilize/status, POST /api/stabilize/start, POST /api/stabilize/cancel, each with ?path=<path relative to the gallery root>.

## Video jobs: Stabilize, Clean up, queue (player 1.7, app stabilize.js + queue.html)

* One job system (`stabilize.js`) runs **Stabilize** (`name_stabilized.ext`) and **Clean up** (`name_edited.ext`) one at a time.
  Copies keep the original's metadata and file date. The queue is saved in `tools/stabilize/queue.json` and resumes when
  the app starts; `speed.json` holds the learned speed of this computer, `probe.json` caches video facts. Keep `tools/stabilize/`
  out of release zips (it is per drive) and leave it alone on update.
* Clean up (Digital8/DV, other interlaced or SD video): bwdif deinterlace (60 fps, 30 fps, or 60 fps + stabilize), crop tape edges,
  deblock, hqdn3d, colour smoothing for DV's 4:1:1 chroma, square pixels at 960x720 / 1280x720, BT.601 -> BT.709.
* Gyroflow: offered as a Stabilize strength only when the file has motion data (GoPro/Sony/DJI/Insta360/camm tracks, or a known
  camera model) and Gyroflow is installed in `tools/gyroflow/` (Gyroflow.exe there or one folder down, as the release zip unpacks).
* Player gear menu: Stabilize / Clean up old video rows with time estimates per option, "N% · X min left" on the chip,
  an Original / Stabilized / Cleaned up switch (chip click cycles), and **Video jobs**, which opens `/queue`.
* `/queue` page: every video from `gallery/data.js` with album/year/name filters, tags for tapes and motion data, per-video and total
  estimates, Add to queue, live queue with progress, time left, pause and remove, and a Finished list.
* HTTP: `/api/stabilize/{status,info,start,cancel,queue,batch,probe,estimate,clear,pause}`; see the header of stabilize.js.

## Rotation for thumbnails (1.7.1)
* `GalleryVideo.rotation(id)` returns the rotation picked in the player for that asset id (0/90/180/270; stored as `gvp:rot:<id>`).
* When the user rotates, the player fires `window` event `gallery-video-rotate` with `detail = {id, key, rotation}`, so a grid can update live.
* Thumbnail CSS: `transform: rotate(Ndeg)`; for 90/270 in a non-square tile, also `scale(tileW/tileH)` (or the inverse) so it still covers the tile.
