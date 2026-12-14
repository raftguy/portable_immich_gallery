#!/usr/bin/env python3
"""make_datajs.py v2 - build gallery/data.js for Starthere.html.

The exporter writes manifest.json (plain JSON); Starthere.html wants
gallery/data.js containing `window.MANIFEST = {...};`. This script makes that
file and derives each asset's thumbnail/preview path from the files that
actually exist under <out>/gallery/{thumbs,preview}, so the gallery can be
built while the originals are still downloading.
"""
import argparse
import json
import sys
import time
from pathlib import Path

MANIFEST_DEFAULT = "_work/manifest.json"
OUT_DEFAULT = (json.loads(Path("config.json").read_text(encoding="utf-8-sig")).get("output_dir")
               if Path("config.json").exists() else "Photos Gallery")

ap = argparse.ArgumentParser()
ap.add_argument("--manifest", default=MANIFEST_DEFAULT)
ap.add_argument("--out", default=OUT_DEFAULT,
                help="folder holding Starthere.html plus gallery\\ and library\\")
args = ap.parse_args()

src, out = Path(args.manifest), Path(args.out)
if not src.exists():
    sys.exit(f"Manifest not found: {src}")
if not out.is_dir():
    sys.exit(f"Output folder not found: {out}")

mf = json.loads(src.read_text(encoding="utf-8-sig"))
assets = mf.get("assets") or []
if not assets:
    sys.exit("Manifest has no 'assets' - did 'manifest' run with albums ticked?")

thumbs_dir = out / "gallery" / "thumbs"
prev_dir = out / "gallery" / "preview"


def find(folder, aid):
    for ext in (".webp", ".jpg"):          # thumbnails land as webp, previews as jpg
        if (folder / f"{aid}{ext}").exists():
            return f"gallery/{folder.name}/{aid}{ext}"
    return None


have_thumb = have_prev = 0
for a in assets:
    t, p = a.get("thumbnail") or find(thumbs_dir, a["id"]), a.get("preview") or find(prev_dir, a["id"])
    if t:
        a["thumbnail"], have_thumb = t, have_thumb + 1
    else:
        a.pop("thumbnail", None)
    if p:
        a["preview"], have_prev = p, have_prev + 1
    else:
        a.pop("preview", None)

dest = out / "gallery" / "data.js"
dest.parent.mkdir(parents=True, exist_ok=True)
head = "/* generated %s from %s - do not edit */\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), src)
body = json.dumps(mf, ensure_ascii=True, separators=(",", ":")) + ";\n"
dest.write_bytes((head + "window.MANIFEST = " + body).encode("ascii"))

print(f"WROTE  {dest}")
print(f"       {dest.stat().st_size:,} bytes")
print(f"       assets {len(assets)} | thumbnails {have_thumb} | previews {have_prev} "
      f"| albums {len(mf.get('albums', []))} | people {len(mf.get('people', []))} "
      f"| stacks {len(mf.get('stacks', []))}")
if len(assets) - have_thumb:
    print(f"       {len(assets) - have_thumb} asset(s) have no thumbnail/preview yet - those tiles stay")
    print("       blank until 'download' finishes; just re-run this script afterwards.")
print("       now open Starthere.html and press Ctrl+F5")
