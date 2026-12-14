#!/usr/bin/env python3
"""immich_people.py - fetch people pictures and face boxes from Immich (read-only).

Writes, inside the gallery folder:
  gallery/people/<person-id>.jpg   Immich's own picture for each person in the gallery
  gallery/people.js                window.PEOPLE = {byName: {...}, faces: {...}}

START HERE.html picks people.js up automatically: people get their Immich
pictures, and face boxes come straight from Immich's face list, so they work
even if the manifest has no face data.

Only GET requests are made. The API key needs person.read and face.read
(plus asset.read, which the exporter already uses).

USAGE
    python immich_people.py                         uses config.json + the gallery in output_dir
    python immich_people.py --out "E:\\Photos Gallery"
    python immich_people.py --no-faces              pictures only (fast)
    python immich_people.py --fresh                 re-download everything
"""
import argparse
import concurrent.futures as cf
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--config", default=str(HERE / "config.json"))
ap.add_argument("--out", help="gallery folder (holds START HERE.html, gallery\\, library\\); default: output_dir from config.json")
ap.add_argument("--no-faces", action="store_true", help="skip face boxes, only fetch people pictures")
ap.add_argument("--fresh", action="store_true", help="ignore cached answers and pictures")
ap.add_argument("--workers", type=int, default=0)
args = ap.parse_args()

cfg_path = Path(args.config)
if not cfg_path.exists():
    sys.exit(f"config.json not found: {cfg_path}")
cfg = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
key = os.environ.get("IMMICH_API_KEY") or cfg.get("api_key") or ""
if not key or key.upper().startswith("PASTE"):
    sys.exit("No API key: set IMMICH_API_KEY or put api_key in config.json")
base = str(cfg.get("server", "")).rstrip("/")
if not base:
    sys.exit("config.json has no 'server'")
if not base.endswith("/api"):
    base += "/api"
out = Path(args.out or cfg.get("output_dir") or ".")
work = Path(cfg.get("work_dir") or "_work")
if not work.is_absolute():
    work = HERE / work
workers = args.workers or int(cfg.get("workers") or 4)

# ---- the gallery's asset list -------------------------------------------------
data_js = out / "gallery" / "data.js"
mf = None
if data_js.exists():
    t = data_js.read_text(encoding="utf-8-sig")
    m = re.search(r"window\.MANIFEST\s*=\s*", t)
    if m:
        mf = json.loads(t[m.end():].rstrip().rstrip(";"))
if mf is None and (work / "manifest.json").exists():
    mf = json.loads((work / "manifest.json").read_text(encoding="utf-8-sig"))
if not mf:
    sys.exit(f"No gallery found: {data_js} (run make_datajs.py first) or {work / 'manifest.json'}")
asset_ids = [a["id"] for a in mf.get("assets", []) if a.get("id")]
gallery_names = {p.get("name") for p in mf.get("people", []) if p.get("name")}
print(f"Gallery: {out}\n         {len(asset_ids)} assets, {len(gallery_names)} named people")


# ---- HTTP (read-only) ---------------------------------------------------------
def get(path, params=None, raw=False, tries=4):
    url = base + path + ("?" + urllib.parse.urlencode(params) if params else "")
    for attempt in range(1, tries + 1):
        try:
            req = urllib.request.Request(url, headers={"x-api-key": key, "Accept": "*/*" if raw else "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                b = r.read()
                return b if raw else json.loads(b)
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 404):
                raise RuntimeError(f"HTTP {e.code} for {path}"
                                   + (" - the API key needs person.read / face.read" if e.code in (401, 403) else ""))
            err = e
        except Exception as e:      # network hiccup: retry
            err = e
        time.sleep(min(10, attempt * 2))
    raise RuntimeError(f"{path}: {err}")


# ---- 1. people + their pictures ---------------------------------------------
people, page = [], 1
while True:
    r = get("/people", {"withHidden": "true", "page": page, "size": 500})
    people += r.get("people", [])
    if not r.get("hasNextPage"):
        break
    page += 1
named = [p for p in people if p.get("name") and (not gallery_names or p["name"] in gallery_names)]
print(f"Immich:  {len(people)} people, {len(named)} of them named and in this gallery")

pdir = out / "gallery" / "people"
pdir.mkdir(parents=True, exist_ok=True)
by_name, lock = {}, threading.Lock()


def pic(p):
    dest = pdir / f"{p['id']}.jpg"
    if args.fresh or not dest.exists() or dest.stat().st_size == 0:
        try:
            b = get(f"/people/{p['id']}/thumbnail", raw=True)
            tmp = dest.with_suffix(".tmp")
            tmp.write_bytes(b)
            os.replace(tmp, dest)
        except Exception as e:
            print(f"  picture failed for {p['name']}: {e}")
            return
    with lock:
        # two Immich people can share a name; keep the one with a picture first seen
        by_name.setdefault(p["name"], {"id": p["id"], "thumb": f"gallery/people/{p['id']}.jpg"})


with cf.ThreadPoolExecutor(workers) as ex:
    list(ex.map(pic, named))
print(f"         {len(by_name)} pictures in {pdir}")

# ---- 2. face boxes, one call per asset (cached in _work/faces) ----------------
faces = {}
if not args.no_faces:
    cache = work / "faces"
    cache.mkdir(parents=True, exist_ok=True)
    done, failed, t0 = [0], [], time.time()

    def one(aid):
        c = cache / f"{aid}.json"
        if c.exists() and not args.fresh:
            fl = json.loads(c.read_text(encoding="utf-8"))
        else:
            try:
                fl = get("/faces", {"id": aid})
            except Exception as e:
                failed.append((aid, str(e)))
                fl = None
            if fl is not None:
                c.write_text(json.dumps(fl), encoding="utf-8")
        rows = []
        for f in fl or []:
            per = f.get("person") or {}
            rows.append({"name": per.get("name") or "", "pid": per.get("id") or "",
                         "x1": f.get("boundingBoxX1"), "y1": f.get("boundingBoxY1"),
                         "x2": f.get("boundingBoxX2"), "y2": f.get("boundingBoxY2"),
                         "w": f.get("imageWidth"), "h": f.get("imageHeight")})
        with lock:
            if rows:
                faces[aid] = rows
            done[0] += 1
            if done[0] % 200 == 0 or done[0] == len(asset_ids):
                rate = done[0] / max(time.time() - t0, 0.01)
                print(f"\r  faces: {done[0]}/{len(asset_ids)}  ({rate:.0f}/s)   ", end="", flush=True)

    with cf.ThreadPoolExecutor(workers) as ex:
        list(ex.map(one, asset_ids))
    print()
    n = sum(len(v) for v in faces.values())
    print(f"         {n} faces on {len(faces)} assets" + (f", {len(failed)} failed (re-run to retry)" if failed else ""))
    if failed and len(failed) == len(asset_ids):
        print("  every face request failed: " + failed[0][1])

dest = out / "gallery" / "people.js"
body = json.dumps({"byName": by_name, "faces": faces}, ensure_ascii=True, separators=(",", ":"))
dest.write_text("/* generated %s by immich_people.py - do not edit */\nwindow.PEOPLE=%s;\n"
                % (time.strftime("%Y-%m-%d %H:%M:%S"), body), encoding="ascii")
print(f"WROTE    {dest} ({dest.stat().st_size:,} bytes). Reopen the gallery to see it.")
