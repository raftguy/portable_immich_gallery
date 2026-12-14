# Refresh gallery from Immich

Updates a gallery you already exported. It brings over new descriptions, people, face boxes, people pictures, albums and tags, then rebuilds `gallery/data.js`. By default it downloads no photos or videos.

## Install

Copy these two files into the folder that holds `run_immich_export.bat` and `config.json`:

- `immich_refresh.py`
- `Refresh from Immich.bat`

Nothing else changes. It uses the same `config.json`, `albums.csv` and API key as the exporter.

## Use

Double-click **Refresh from Immich.bat**. A window opens:

![picker](screenshot-picker.png)

- **Information** is ticked. This is quick and only a few MB.
- **Photos and videos** is unticked:
  - *Download photos and videos added to your albums* gets items that were added to your ticked albums since the last export.
  - *Re-download originals that are missing from the drive* restores files that were deleted or never finished.
  - *Fill in missing thumbnails and previews* downloads small preview images for items that don't have them.
  - *Check existing originals against Immich checksums* reads every file and reports any that differ from Immich. It changes nothing.
- **Preview only** shows what would change without writing anything.

Before anything downloads, it shows the file count, total size and free space, then asks you to confirm.

When it finishes, reopen the gallery or press Ctrl+F5.

## Safety

- **Immich is read-only.** The tool only reads from the server. Its one POST is a search, which changes nothing.
- **Originals are never overwritten.** Files already on the drive are never replaced, moved or deleted. A new file gets a name that's still free. For example, if a different `IMG_0001.jpg` is already there, the new one is saved as `IMG_0001 (2).jpg`.
- **No duplicates.** Items are matched by Immich id and by checksum, so a second copy of a photo you already have is skipped.
- **Downloads are checked.** Each one is first saved as a `.part` file and compared with Immich's checksum before it gets its final name. An interrupted download resumes where it stopped.
- **Backups.** `manifest.json` and `data.js` are copied to `_work\backups\` before each run, and a summary is added to `_work\refresh_report.txt`.
- **Nothing half-written.** If you close the window midway, the gallery files stay as they were.

## Command line

```
python immich_refresh.py                      window with checkboxes
python immich_refresh.py --no-gui             same choices in the console
python immich_refresh.py --yes                info only, no questions
python immich_refresh.py --yes --with new,missing,thumbs
python immich_refresh.py --dry-run
```

## Notes

- **API key permissions.** The key needs `asset.read`, plus `person.read` and `face.read` for people and faces, `album.read` for albums and `asset.download` for downloads. If one is missing, that part is skipped with a note and the rest still runs.
- **Older Immich servers.** On an older server, face boxes are read from the item details instead of `/api/faces`.
- **File names.** New downloads copy the naming pattern of the files you already have, such as `library/<album>/<file>`. If no pattern is found, they go to `library/Added <date>/`.
- **Parent album.** If `parent_album` is set in config.json, new items outside that album are skipped, just like in the exporter.
- **people.js.** The tool also rewrites `gallery/people.js`, so it supersedes `immich_people.py`.
- **Order of runs.** Run the refresh after the exporter's Manifest or Download steps. Those steps rebuild the manifest from scratch.
- **Tests.** `tests/run_tests.py` runs everything against a mock Immich server and needs no real key.
