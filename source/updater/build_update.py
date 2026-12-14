#!/usr/bin/env python3
"""
build_update.py - makes a Family Gallery update from the current app files.

    python build_update.py                       # uses payload.json next to this script
    python build_update.py --version 1.2.0       # same, with a different version number
    python build_update.py --release             # also write dist/release/ for a GitHub release

If private-payload.json sits next to payload.json, its "files" are added too. Use it for personal files such as
gallery/site-config.js (the gallery's name). It is git-ignored and never goes into a public release.

Reads payload.json (version, notes, and which file goes where on the drive) and writes, in dist/:

    gallery-update-<version>.zip   send this to the person with the drive. They unzip it and double-click
                                   "Install update.bat". It finds the gallery USB drive by itself.
    online/                        upload the CONTENTS of this folder to the update web address (only if you
                                   use the online check). Files are named by their SHA-256, so old and new
                                   versions can sit side by side and the updater downloads only what changed.

The updater itself (src/) is always included, so every update also keeps the updater current.
Python standard library only. Works on Windows, macOS and Linux.
"""
import argparse, hashlib, json, os, re, shutil, sys, zipfile, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE / "src" if (HERE / "src").is_dir() else HERE.parents[1] / "Gallery Files"   # the updater's own files
DIST = HERE / "dist"

# Same rules as Test-SafeTarget in update.ps1: the only places an update may write.
DENY = [r"^(library|gallery/playback|gallery/thumbs?|gallery/preview|gallery/people)(/|$)", r"^gallery/(data|favorites|people)\.js$"]
CREATE_ONLY = r"^gallery/site-config\.js$"   # may be created once on a drive, never replaced
ALLOW = [r"^START HERE\.html$", r"^[^/]+\.(bat|cmd|ps1|txt)$", r"^gallery/[^/]+\.(js|css)$",
         r"^tools/(update|server)/[^/]+$", r"^\{app\}/resources/app\.asar$"]

UPDATER_FILES = [  # (source under src/, target on the drive)
    ("tools/update/update.ps1", "tools/update/update.ps1"),
    ("tools/update/Undo last update.bat", "tools/update/Undo last update.bat"),
    ("tools/update/components.json", "tools/update/components.json"),
    ("Update Gallery.bat", "Update Gallery.bat"),
]


def safe(t, create_only=False):
    t = t.replace("\\", "/")
    if ".." in t.split("/") or ":" in t or t.startswith("/"):
        return False
    if re.search(CREATE_ONLY, t, re.I):
        return create_only
    if any(re.search(p, t, re.I) for p in DENY):
        return False
    return any(re.search(p, t, re.I) for p in ALLOW)


def data_of(path):
    b = Path(path).read_bytes()
    if Path(path).suffix.lower() in (".bat", ".cmd"):  # cmd.exe needs CRLF
        b = b.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
    return b


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--payload", default=str(HERE / "payload.json"))
    ap.add_argument("--version")
    ap.add_argument("--release", action="store_true", help="also write dist/release/ (the files for a GitHub release)")
    ap.add_argument("--full-app", help="with --release: a ready Electron app folder; adds Gallery-Files-<version>.zip, the whole "
                                       "Gallery Files folder (no photos) to copy onto a new or existing drive")
    ap.add_argument("--public", action="store_true", help="ignore private-payload.json")
    ap.add_argument("--dist", help="output folder (default: dist next to this script)")
    ap.add_argument("--private", help="private payload file (default: private-payload.json next to the payload)")
    a = ap.parse_args()
    global DIST
    if a.dist:
        DIST = Path(a.dist).resolve()
    cfg_path = Path(a.payload).resolve()
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    version = a.version or cfg["version"]
    items = [(cfg_path.parent, f) for f in cfg["files"]]
    priv = Path(a.private).resolve() if a.private else cfg_path.parent / "private-payload.json"
    if priv.is_file() and not a.public:
        print(f"  + private files from {priv.name} (do not publish this build)")
        pf = json.loads(priv.read_text(encoding="utf-8"))["files"]
        mine = {f["target"].lower() for f in pf}
        items = [i for i in items if i[1]["target"].lower() not in mine] + [(priv.parent, f) for f in pf]   # private wins
    entries = [(SRC / s, t, {}) for s, t in UPDATER_FILES]
    url_file = SRC / "tools/update/update-url.txt"
    if any(l.strip().startswith("http") for l in url_file.read_text().splitlines()):
        entries.append((url_file, "tools/update/update-url.txt", {}))
    for base, f in items:
        src = (base / f["source"]).resolve()
        if not src.is_file():
            if f.get("optional"):
                print(f"  (skipped, not found: {f['source']})"); continue
            sys.exit(f"Missing file: {src}")
        entries.append((src, f["target"], {k: True for k in ("onlyIfPresent", "onlyIfMissing") if f.get(k)}))

    files, blobs, seen = [], {}, set()
    for src, target, flags in entries:
        if not safe(target, bool(flags.get("onlyIfMissing"))):
            sys.exit(f"Refusing target '{target}': updates may only change app files, never photos, data.js or favorites.")
        if target.lower() in seen:
            sys.exit(f"Two files go to '{target}'.")
        seen.add(target.lower())
        b = data_of(src)
        h = hashlib.sha256(b).hexdigest()
        blobs[h] = b
        e = {"target": target, "sha256": h, "size": len(b)}
        e.update(flags)
        files.append(e)
        print(f"  {target:45s} {len(b):>9,} bytes  <- {src}")

    manifest = {"format": 1, "version": version, "date": datetime.date.today().isoformat(),
                "notes": cfg.get("notes", []), "files": files}
    mjson = json.dumps(manifest, indent=2)

    DIST.mkdir(exist_ok=True)
    name = f"gallery-update-{version}"
    zpath = DIST / f"{name}.zip"
    guide = (HERE / "end-user" / "How to install.txt").read_text(encoding="utf-8").replace("{VERSION}", version)
    install_bat = data_of(HERE / "end-user" / "Install update.bat")
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.writestr(f"{name}/Install update.bat", install_bat)
        z.writestr(f"{name}/How to install.txt", guide.replace("\n", "\r\n"))
        z.writestr(f"{name}/update/update.json", mjson)
        z.writestr(f"{name}/update/update.ps1", data_of(SRC / "tools/update/update.ps1"))
        for h, b in blobs.items():
            z.writestr(f"{name}/update/files/{h}", b)

    online = DIST / "online"
    (online / "files").mkdir(parents=True, exist_ok=True)
    for h, b in blobs.items():
        (online / "files" / h).write_bytes(b)
    (online / "update.json").write_text(mjson, encoding="utf-8")
    if a.release:   # release assets: update.json + the small update zip (+ the full Gallery Files zip)
        rel = DIST / "release"
        shutil.rmtree(rel, ignore_errors=True); rel.mkdir(parents=True)
        shutil.copy2(zpath, rel / zpath.name)
        zsha = hashlib.sha256(zpath.read_bytes()).hexdigest()
        (rel / "update.json").write_text(json.dumps(dict(manifest, zip=zpath.name, zipSha256=zsha), indent=2), encoding="utf-8")
        if a.full_app:
            full = rel / f"Gallery-Files-{version}.zip"
            app_dir = Path(a.full_app).resolve()
            with zipfile.ZipFile(full, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
                for f in sorted(SRC.rglob("*")):
                    rel_name = f.relative_to(SRC).as_posix()
                    if f.is_file() and not (rel_name == "tools/gallery-app/README.txt"):
                        z.writestr("Gallery Files/" + rel_name, data_of(f))
                for f in sorted(app_dir.rglob("*")):
                    if f.is_file():
                        z.write(f, "Gallery Files/tools/gallery-app/" + f.relative_to(app_dir).as_posix())
                z.writestr("Gallery Files/tools/update/installed.json",
                           json.dumps({"version": version, "date": manifest["date"], "from": "full download"}, indent=2))
            print(f"  {full}  ({full.stat().st_size:,} bytes)")
        print(f"  {rel}{os.sep}  (attach every file in it to the GitHub release)")
    print(f"\nVersion {version}: {len(files)} files")
    print(f"  {zpath}  ({zpath.stat().st_size:,} bytes)")
    print(f"  {online}{os.sep}  (upload its contents for the online check)")


if __name__ == "__main__":
    main()
