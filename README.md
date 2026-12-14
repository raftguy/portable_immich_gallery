# Portable Immich Gallery

Copy your [Immich](https://immich.app) albums onto a USB drive and browse them on any computer, with no server, no internet and nothing to install.

- **Viewer**: one HTML page (`START HERE.html`) with albums, people and face boxes, descriptions, map links, favorites, stacks and search. It works straight from the drive in any browser.
- **Video player**: chapters from descriptions, speed control, YouTube-style keys, and it remembers where you stopped. It also has a tool that makes cleaned-up copies of old tape videos.
- **Desktop app** (optional): a small Electron wrapper that serves the drive locally. It converts videos the browser can't play on the fly with ffmpeg, and saves favorites back to the drive.
- **Immich tools**: a read-only exporter (originals, thumbnails, previews, sidecars, resumable downloads) and a refresh tool. The refresh tool updates descriptions, people, faces, albums and tags without downloading photos again.
- **Updater**: keeps the viewer and app on a drive up to date from this repo's releases, or from an update zip. It never touches photos, videos, the photo list or favorites.

## Layout

| Folder | What it is |
|---|---|
| `viewer/` | Files that go at the top of the gallery drive |
| `app/` | Electron app source (`main.js`, `server.js`). Packed into `resources/app.asar` |
| `immich/` | Exporter, refresh tool, people/faces fetcher, `config.example.json`, tests |
| `video-player/` | Player integration notes and a demo page |
| `updater/` | Update builder, the on-drive updater (`src/`) and the end-user install files |

## A gallery drive

The gallery can sit at the top of the drive or in a subfolder. A tidy layout keeps everything in one folder and puts shortcuts at the top:

```
Start Gallery (shortcut)      -> Gallery Files\Start Gallery.bat
Images Backup (shortcut)      -> Gallery Files\library
Gallery Files\
  START HERE.html             the gallery (open it, or use Start Gallery.bat)
  Start Gallery.bat           opens the app if present, else a local server, else the plain page
  Update Gallery.bat          checks for updates
  gallery\                    data.js (photo list), favorites.js, people.js, thumbs\, preview\,
                              video-player.js/.css, site-config.js (gallery name)
  library\                    the original photos and videos, by album
  tools\gallery-app\          the desktop app (optional)
  tools\update\               the updater, its backups and log
```

Make the shortcuts relative so they work whatever drive letter the USB gets: set the target to `%windir%\explorer.exe "Gallery Files\Start Gallery.bat"` and leave **Start in** empty. The updater finds the gallery folder by itself, at the top of any drive or one folder down. It never touches anything outside that folder, or anything in `library\` or `tools\` other than `tools\update\` and the app's `app.asar`.

## Making a gallery

1. Copy `immich/config.example.json` to `config.json`. Fill in your server, an API key (read-only permissions are enough) and `output_dir`.
2. Run `immich/run_immich_export.bat` and follow the menu: probe, albums, manifest, download.
3. Copy the files in `viewer/` to the top of the drive.
4. Copy `viewer/gallery/site-config.example.js` to `gallery/site-config.js` and set your gallery's name.

Later, use `immich/Refresh from Immich.bat` to bring over new descriptions, people and albums (see `immich/REFRESH.md`).

## Releasing an update

Edit `updater/payload.json` (version and notes) and push. Then on GitHub open **Releases > Draft a new release**, type a new tag such as `v1.2.0`, and click **Publish release**.

The `release` workflow packs `app/` into `app.asar`, builds the update, and attaches it to the release. Drives that have the updater pick it up with **Update Gallery.bat**. Only files that changed are downloaded. People without internet can be sent the `gallery-update-<version>.zip` from the release instead.

## License

MIT. The video player icons are Material Design icons (Apache License 2.0).
