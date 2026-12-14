# Portable Immich Gallery

Copy your [Immich](https://immich.app) albums onto a USB drive and browse them on any computer, with no server, no internet and nothing to install.

- **Viewer**: one HTML page with albums, people and face boxes, descriptions, map links, favorites, stacks and search. It opens straight from the drive in any browser.
- **Desktop app** (optional, Windows): plays videos the browser can't, saves favorites back to the drive, and has **Refresh from Immich** and **Check for updates** buttons.
- **Video player**: chapters from descriptions, speed control, YouTube-style keys, and it remembers where you stopped.
- **Immich tools**: a read-only exporter and a refresh tool that brings over new descriptions, people and albums without downloading photos again.
- **Updater**: updates the viewer and app from this page's releases. It never touches photos, videos, the photo list or favorites.

## This repository is laid out like the drive

```
(USB drive)
├─ Start Gallery            shortcut → Gallery Files\Start Gallery.bat   (you make these, see below)
├─ Images Backup            shortcut → Gallery Files\library
└─ Gallery Files\           ← this folder in the repository
   ├─ START HERE.html       the gallery
   ├─ Start Gallery.bat     opens the app if present, else a local server, else the page in a browser
   ├─ Update Gallery.bat    updates the viewer and app (the app's sidebar button does the same)
   ├─ gallery\              viewer code + the photo list, thumbnails and favorites (made by the exporter)
   ├─ library\              your original photos and videos, by album (made by the exporter)
   └─ tools\
      ├─ gallery-app\       the desktop app
      ├─ update\            the updater, its backups and log
      ├─ immich\            exporter and refresh tool (Python)
      ├─ ffmpeg\  VideoLAN\  python\   optional helpers (see the README.txt in each)
source\                     for developers only: app source, update builder, tests
```

Folders the exporter fills (`library\`, and `data.js`, `thumbs\` and so on in `gallery\`) are empty here. They're yours and never part of an update.

## Get it

From the [latest release](https://github.com/raftguy/portable_immich_gallery/releases/latest):

| You have | Download | What to do |
|---|---|---|
| Nothing yet | `Gallery-Files-<version>.zip` | Unzip it to the USB drive. You get `Gallery Files\` with the desktop app included. Then export your photos into it (below). |
| A gallery drive with the updater | nothing | In the app, click **Check for updates** at the bottom of the sidebar, or double-click `Update Gallery.bat`. |
| A gallery drive without the updater | `gallery-update-<version>.zip` | Unzip it and double-click **Install update.bat**. It finds the gallery if it's next to it, or asks you to choose the folder. |

You can also unzip `Gallery-Files-<version>.zip` over an existing `Gallery Files` folder. It holds only app files, so your photos, `data.js` and favorites are left alone.

### Shortcuts at the top of the drive

Right-click the top of the drive, choose **New > Shortcut**, and enter `%windir%\explorer.exe "Gallery Files\Start Gallery.bat"`. Then open the shortcut's **Properties** and clear **Start in**. A shortcut made this way works whatever drive letter the USB gets. Do the same with `"Gallery Files\library"` for the photos folder.

## Making a gallery

1. In `Gallery Files\tools\immich\`, copy `config.example.json` to `config.json`. Fill in your Immich address, an API key (read-only permissions are enough) and `output_dir`, which is the `Gallery Files` folder on the drive.
2. Run `run_immich_export.bat` and follow the menu: probe, albums, manifest, download.
3. Optionally, copy `gallery\site-config.example.js` to `gallery\site-config.js` and set the gallery's name.

Later, use **Refresh from Immich** in the app, or `tools\immich\Refresh from Immich.bat`, to bring over new descriptions, people and albums (see `tools/immich/REFRESH.md`).

## Releasing an update

1. Change the files, then raise `version` and edit `notes` in `source/updater/payload.json`. Commit and push.
2. On GitHub, open **Releases > Draft a new release**, type a new tag such as `v1.3.0`, and click **Publish release**.

The `release` workflow builds `app.asar` from `source/app` and makes the update zip and the Gallery Files zip (with Electron 45.7.0 for Windows), then attaches them to the release. Drives pick the update up from the app's **Check for updates** button.

## License

MIT. The video player icons are Material Design icons (Apache License 2.0).
