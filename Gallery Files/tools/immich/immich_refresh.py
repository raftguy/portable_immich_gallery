#!/usr/bin/env python3
"""
immich_refresh.py - bring an existing gallery up to date with Immich.

By default it refreshes INFORMATION only (no photo or video downloads):
  - descriptions, dates, favorites, ratings, camera details, locations
  - people and face boxes
  - people pictures (small, gallery/people/<id>.jpg)
  - album names, descriptions and which photos are in each album
  - tags
then rebuilds gallery/data.js (and gallery/people.js) so the viewer shows it.

Optional media steps (off unless you tick them):
  - download photos/videos added to your albums since the last export
  - re-download originals that are missing from the drive
  - fill in missing thumbnails and previews
  - check existing originals against Immich's checksums (read-only)

Safety rules
  * Only GET requests (plus POST /search/metadata, which is a read-only search)
    are sent to Immich. Nothing on the server is changed.
  * An original that is already on the drive is NEVER overwritten, moved or
    deleted. New files go to a name that does not exist yet.
  * An item is never added twice: matched by Immich id and by checksum.
  * manifest.json and data.js are backed up to <work_dir>/backups first.

USAGE
    python immich_refresh.py                 opens a window with checkboxes
    python immich_refresh.py --no-gui        same choices, asked in the console
    python immich_refresh.py --yes           info only, no questions
    python immich_refresh.py --yes --with new,missing,thumbs
    python immich_refresh.py --dry-run       show what would change, write nothing

Options for --with / --without:
    info, people, pictures, albums, tags          (info group, on by default)
    new, missing, thumbs, verify                  (media group, off by default)

Needs Python 3.8+. No extra packages.
"""

import argparse
import base64
import concurrent.futures as cf
import errno
import hashlib
import json
import os
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERSION = "1.0"

OPTIONS = [
    # key, group, default, label
    ("info", "info", True, "Descriptions, dates, favorites, camera details and locations"),
    ("people", "info", True, "People and face boxes"),
    ("pictures", "info", True, "People pictures (small, about 10 KB each)"),
    ("albums", "info", True, "Album names, descriptions and which photos are in each album"),
    ("tags", "info", True, "Tags"),
    ("new", "media", False, "Download photos and videos added to your albums since the last export"),
    ("missing", "media", False, "Re-download originals that are missing from the drive"),
    ("thumbs", "media", False, "Fill in missing thumbnails and previews"),
    ("verify", "media", False, "Check existing originals against Immich checksums (slow: reads every file, changes nothing)"),
]
OPT_KEYS = [o[0] for o in OPTIONS]

WIN_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def say(msg=""):
    print(msg, flush=True)


def human(n):
    n = float(n or 0)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or u == "TB":
            return f"{int(n)} {u}" if u == "B" else f"{n:.1f} {u}"
        n /= 1024


def jload(p, default=None):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return default


def jdump_atomic(obj, p):
    p = Path(p)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, p)


def sha1_b64(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return base64.b64encode(h.digest()).decode()


# ---------------------------------------------------------------------------
# Immich API (read-only)
# ---------------------------------------------------------------------------

class ApiError(Exception):
    def __init__(self, code, msg):
        super().__init__(f"HTTP {code}: {msg}")
        self.code = code


class Immich:
    def __init__(self, server, key, timeout=60):
        base = str(server).rstrip("/")
        if not base.endswith("/api"):
            base += "/api"
        self.base, self.key, self.timeout = base, key, timeout

    def _req(self, path, params=None, body=None):
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
        req.add_header("x-api-key", self.key)
        req.add_header("Accept", "application/json")
        if data:
            req.add_header("Content-Type", "application/json")
        return req

    def json(self, path, params=None, body=None, tries=3):
        last = None
        for i in range(tries):
            try:
                with urllib.request.urlopen(self._req(path, params, body), timeout=self.timeout) as r:
                    return json.loads(r.read().decode("utf-8") or "null")
            except urllib.error.HTTPError as e:
                txt = ""
                try:
                    txt = e.read().decode("utf-8", "replace")[:200]
                except Exception:
                    pass
                if e.code < 500 and e.code != 429:
                    raise ApiError(e.code, txt or e.reason)
                last = ApiError(e.code, txt or e.reason)
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                last = e
            time.sleep(1.5 * (i + 1))
        raise last

    def download(self, path, dest_part, params=None, tries=4, on_bytes=None):
        """Download to dest_part (a .part file), resuming with Range if it exists.
        Returns (size, content_type). Never touches anything but dest_part."""
        dest_part = Path(dest_part)
        dest_part.parent.mkdir(parents=True, exist_ok=True)
        last = None
        for i in range(tries):
            have = dest_part.stat().st_size if dest_part.exists() else 0
            req = self._req(path, params)
            req.add_header("Accept", "*/*")
            if have:
                req.add_header("Range", f"bytes={have}-")
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    status = getattr(r, "status", 200)
                    mode = "ab" if (have and status == 206) else "wb"
                    size = have if mode == "ab" else 0
                    with open(dest_part, mode) as f:
                        while True:
                            b = r.read(1 << 20)
                            if not b:
                                break
                            f.write(b)
                            size += len(b)
                            if on_bytes:
                                on_bytes(len(b))
                    if size == 0:
                        raise ValueError("empty response")
                    return size, r.headers.get("Content-Type", "") or ""
            except urllib.error.HTTPError as e:
                if e.code < 500 and e.code not in (408, 416, 429):
                    raise ApiError(e.code, e.reason)
                if e.code == 416:          # stale .part bigger than the file
                    dest_part.unlink()
                last = e
            except OSError as e:
                if getattr(e, "errno", None) == errno.ENOSPC:
                    raise RuntimeError("OUT OF DISK SPACE on the gallery drive") from e
                last = e
            except ValueError as e:
                last = e
            time.sleep(min(15, 3 * (i + 1)))
        raise last


def paged_people(api):
    out, page = [], 1
    while True:
        r = api.json("/people", {"withHidden": "true", "page": page, "size": 1000})
        items = r.get("people", []) if isinstance(r, dict) else (r or [])
        out += items
        if not (isinstance(r, dict) and r.get("hasNextPage")) or not items:
            return out
        page += 1


def album_asset_ids(api, album):
    """Album membership. Old servers list assets in GET /albums/{id};
    newer ones (v2+) need a metadata search by albumId."""
    full = api.json(f"/albums/{album['id']}")
    if isinstance(full.get("assets"), list) and (full["assets"] or not full.get("assetCount")):
        return [a["id"] for a in full["assets"]], full
    ids, page, cursor = [], 1, None
    while True:
        body = {"albumIds": [album["id"]], "size": 1000, "withDeleted": False}
        if cursor:
            body["cursor"] = cursor
        else:
            body["page"] = page
        r = api.json("/search/metadata", body=body)
        a = (r or {}).get("assets") or {}
        ids += [x["id"] for x in a.get("items", [])]
        if a.get("nextCursor"):
            cursor = a["nextCursor"]
        elif a.get("nextPage"):
            page = int(a["nextPage"])
        else:
            return ids, full


# ---------------------------------------------------------------------------
# Choosing what to do
# ---------------------------------------------------------------------------

def gui_choose(defaults, info_lines):
    import tkinter as tk
    from tkinter import ttk

    root = tk.Tk()
    root.title("Refresh gallery from Immich")
    root.resizable(False, False)
    vars_ = {k: tk.BooleanVar(value=defaults[k]) for k in OPT_KEYS}
    dry = tk.BooleanVar(value=defaults.get("dry_run", False))
    result = {}

    frm = ttk.Frame(root, padding=14)
    frm.grid()
    ttk.Label(frm, text="Refresh gallery from Immich", font=("Segoe UI", 13, "bold")).grid(sticky="w")
    for line in info_lines:
        ttk.Label(frm, text=line, foreground="#555").grid(sticky="w")

    g1 = ttk.LabelFrame(frm, text=" Information (quick, a few MB at most) ", padding=8)
    g1.grid(sticky="we", pady=(10, 4))
    g2 = ttk.LabelFrame(frm, text=" Photos and videos (can be many GB) ", padding=8)
    g2.grid(sticky="we", pady=4)
    for k, grp, _, label in OPTIONS:
        ttk.Checkbutton(g1 if grp == "info" else g2, text=label, variable=vars_[k]).grid(sticky="w")
    ttk.Label(g2, text="Files already on the drive are never replaced, and nothing is added twice.",
              foreground="#555").grid(sticky="w", pady=(4, 0))

    ttk.Checkbutton(frm, text="Preview only: show what would change, write nothing",
                    variable=dry).grid(sticky="w", pady=(6, 0))

    def setgrp(info, media):
        for k, grp, _, _ in OPTIONS:
            vars_[k].set(info if grp == "info" else media)

    bar = ttk.Frame(frm)
    bar.grid(sticky="we", pady=(12, 0))
    ttk.Button(bar, text="Info only", command=lambda: setgrp(True, False)).pack(side="left")
    ttk.Button(bar, text="Everything", command=lambda: setgrp(True, True)).pack(side="left", padx=6)

    def go():
        result.update({k: v.get() for k, v in vars_.items()})
        result["dry_run"] = dry.get()
        root.destroy()

    ttk.Button(bar, text="Cancel", command=root.destroy).pack(side="right")
    ttk.Button(bar, text="Start", command=go).pack(side="right", padx=6)
    root.bind("<Return>", lambda e: go())
    root.bind("<Escape>", lambda e: root.destroy())
    root.attributes("-topmost", True)
    root.after(400, lambda: root.attributes("-topmost", False))
    root.mainloop()
    return result or None


def console_choose(defaults):
    sel = dict(defaults)
    while True:
        say("\nWhat should be refreshed?  (type numbers to tick or untick, Enter to start, Q to quit)")
        say("  Information")
        for i, (k, grp, _, label) in enumerate(OPTIONS, 1):
            if grp == "media" and OPTIONS[i - 2][1] == "info":
                say("  Photos and videos (can be many GB; existing files are never replaced)")
            say(f"   {i}  [{'x' if sel[k] else ' '}] {label}")
        say(f"   P  [{'x' if sel.get('dry_run') else ' '}] Preview only: write nothing")
        s = input("Choose: ").strip().lower()
        if not s:
            return sel
        if s == "q":
            return None
        for tok in re.split(r"[\s,]+", s):
            if tok == "p":
                sel["dry_run"] = not sel.get("dry_run")
            elif tok.isdigit() and 1 <= int(tok) <= len(OPTIONS):
                k = OPTIONS[int(tok) - 1][0]
                sel[k] = not sel[k]


def ask_yes(prompt, assume):
    if assume:
        return True
    try:
        return input(prompt + " [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:
        return False


# ---------------------------------------------------------------------------
# Manifest helpers
# ---------------------------------------------------------------------------

def person_slim(p, faces=None):
    out = {"id": p.get("id"), "name": p.get("name") or "",
           "birthDate": p.get("birthDate"), "isHidden": bool(p.get("isHidden"))}
    if faces is not None:
        out["faces"] = faces
    return out


def face_slim(f):
    return {k: f.get(k) for k in ("id", "boundingBoxX1", "boundingBoxY1", "boundingBoxX2",
                                  "boundingBoxY2", "imageWidth", "imageHeight", "sourceType")
            if f.get(k) is not None}


def people_from_faces(face_list, hidden):
    """GET /faces result -> (people with faces, unassigned faces)."""
    by, order, unassigned = {}, [], []
    for f in face_list or []:
        per = f.get("person") or None
        pid = per.get("id") if per else None
        if per and (per.get("isHidden") or pid in hidden):
            continue
        if not per or not per.get("name"):
            u = face_slim(f)
            if pid:
                u["personId"] = pid
            unassigned.append(u)
            continue
        if pid not in by:
            by[pid] = person_slim(per, [])
            order.append(pid)
        by[pid]["faces"].append(face_slim(f))
    return [by[i] for i in order], unassigned


def people_from_asset(d, hidden):
    """Older servers embed faces in GET /assets/{id}."""
    people, unassigned = [], []
    for p in d.get("people") or []:
        if p.get("isHidden") or p.get("id") in hidden:
            continue
        fl = [face_slim(f) for f in p.get("faces") or []]
        if p.get("name"):
            people.append(person_slim(p, fl))
        else:
            for f in fl:
                f["personId"] = p.get("id")
                unassigned.append(f)
    for f in d.get("unassignedFaces") or []:
        unassigned.append(face_slim(f))
    return people, unassigned


def tag_list(d):
    out = []
    for t in d.get("tags") or []:
        if isinstance(t, dict):
            out.append({"name": t.get("name"), "value": t.get("value") or t.get("name")})
        elif t:
            out.append({"name": str(t), "value": str(t)})
    return out


def taken_of(d):
    return d.get("localDateTime") or (d.get("exifInfo") or {}).get("dateTimeOriginal") or d.get("fileCreatedAt")


def safe_name(s):
    s = WIN_BAD.sub("_", str(s)).strip().rstrip(". ")
    return s or "_"


def infer_template(assets, details, album_of):
    """Work out how the exporter names files, from assets we already have."""
    cands = {
        "{prefix}{album}/{file}": 0, "{prefix}{yyyy}/{yyyy}-{mm}/{file}": 0,
        "{prefix}{yyyy}/{mm}/{file}": 0, "{prefix}{yyyy}-{mm}/{file}": 0,
        "{prefix}{yyyy}/{file}": 0, "{prefix}{file}": 0,
    }
    prefixes = {}
    checked = 0
    for a in assets:
        d = details.get(a["id"])
        p = (a.get("path") or "").replace("\\", "/")
        if not d or not p:
            continue
        checked += 1
        fname = p.rsplit("/", 1)[-1]
        t = str(taken_of(d) or "")
        for tpl in cands:
            for pre in ("library/", ""):
                v = render(tpl, pre, album_of.get(a["id"], ""), t, fname)
                if v and v.lower() == p.lower():
                    cands[tpl] += 1
                    prefixes[pre] = prefixes.get(pre, 0) + 1
    best = max(cands, key=cands.get) if checked else None
    if best and cands[best] >= max(1, checked * 0.5):
        pre = max(prefixes, key=prefixes.get) if prefixes else "library/"
        return best, pre, cands[best], checked
    return None, "library/", 0, checked


def render(tpl, prefix, album, taken, fname):
    if "{album}" in tpl and not album:
        return None
    y, m = (taken[:4], taken[5:7]) if len(taken) >= 7 else ("unknown", "00")
    return (tpl.replace("{prefix}", prefix).replace("{album}", safe_name(album))
            .replace("{yyyy}", y).replace("{mm}", m).replace("{file}", safe_name(fname)))


def free_path(out, rel, taken_rel):
    """A relative path that is free on disk and not used by another asset."""
    rel = rel.replace("\\", "/")
    stem, dot, ext = rel.rpartition(".")
    if not dot:
        stem, ext = rel, ""
    n, cand = 1, rel
    while (out / cand).exists() or (out / (cand + ".part")).exists() or cand.lower() in taken_rel:
        n += 1
        cand = f"{stem} ({n}).{ext}" if ext else f"{stem} ({n})"
    return cand


# ---------------------------------------------------------------------------
# data.js (same logic as make_datajs.py v2) and people.js
# ---------------------------------------------------------------------------

def merge_into(other, mf):
    """Bring a second manifest (e.g. _work/manifest.json, which the download
    step copies over the gallery's manifest) up to date without dropping
    anything only it has."""
    if not other or not isinstance(other.get("assets"), list):
        return mf
    fresh = {a["id"]: a for a in mf["assets"]}
    seen = set()
    for i, a in enumerate(other["assets"]):
        if a.get("id") in fresh:
            other["assets"][i] = dict(a, **fresh[a["id"]])
            seen.add(a["id"])
    other["assets"] += [a for a in mf["assets"] if a["id"] not in seen]
    by_key = {(g.get("id") or g.get("name")): g for g in mf.get("albums", [])}
    by_name = {g.get("name"): g for g in mf.get("albums", [])}
    olds = other.setdefault("albums", [])
    for i, g in enumerate(olds):
        n = by_key.get(g.get("id")) or by_name.get(g.get("name"))
        if n:
            olds[i] = dict(g, **n)
    have = {g.get("id") or g.get("name") for g in olds}
    olds += [g for g in mf.get("albums", []) if (g.get("id") or g.get("name")) not in have]
    other["people"] = mf.get("people", other.get("people", []))
    other["refreshed"] = mf.get("refreshed")
    return other


def write_datajs(mf, out, src_name):
    thumbs, prev = out / "gallery" / "thumbs", out / "gallery" / "preview"

    def find(folder, aid):
        for ext in (".webp", ".jpg"):
            if (folder / f"{aid}{ext}").exists():
                return f"gallery/{folder.name}/{aid}{ext}"
        return None

    for a in mf.get("assets", []):
        for key, folder in (("thumbnail", thumbs), ("preview", prev)):
            v = a.get(key) or find(folder, a["id"])
            if v:
                a[key] = v
            else:
                a.pop(key, None)
    dest = out / "gallery" / "data.js"
    dest.parent.mkdir(parents=True, exist_ok=True)
    head = "/* generated %s by immich_refresh.py from %s - do not edit */\n" % (
        time.strftime("%Y-%m-%d %H:%M:%S"), src_name)
    body = json.dumps(mf, ensure_ascii=True, separators=(",", ":")) + ";\n"
    tmp = dest.with_name("data.js.tmp")
    tmp.write_bytes((head + "window.MANIFEST = " + body).encode("ascii"))
    os.replace(tmp, dest)
    return dest


def write_peoplejs(mf, out):
    """Keep gallery/people.js (read by the viewer, also made by immich_people.py)
    in step with the refreshed manifest, so stale face data can't shadow it."""
    by_name, faces = {}, {}
    for p in mf.get("people", []):
        if p.get("thumbnail") and p.get("id"):
            by_name.setdefault(p["name"], {"id": p["id"], "thumb": p["thumbnail"]})
    for a in mf.get("assets", []):
        rows = []
        for p in a.get("people") or []:
            for f in p.get("faces") or []:
                rows.append({"name": p.get("name") or "", "pid": p.get("id") or "",
                             "x1": f.get("boundingBoxX1"), "y1": f.get("boundingBoxY1"),
                             "x2": f.get("boundingBoxX2"), "y2": f.get("boundingBoxY2"),
                             "w": f.get("imageWidth"), "h": f.get("imageHeight")})
        for f in a.get("unassignedFaces") or []:
            rows.append({"name": "", "pid": f.get("personId") or "",
                         "x1": f.get("boundingBoxX1"), "y1": f.get("boundingBoxY1"),
                         "x2": f.get("boundingBoxX2"), "y2": f.get("boundingBoxY2"),
                         "w": f.get("imageWidth"), "h": f.get("imageHeight")})
        if rows:
            faces[a["id"]] = rows
    dest = out / "gallery" / "people.js"
    body = json.dumps({"byName": by_name, "faces": faces}, ensure_ascii=True, separators=(",", ":"))
    tmp = dest.with_name("people.js.tmp")
    tmp.write_text("/* generated %s by immich_refresh.py - do not edit */\nwindow.PEOPLE=%s;\n"
                   % (time.strftime("%Y-%m-%d %H:%M:%S"), body), encoding="ascii")
    os.replace(tmp, dest)
    return dest


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def parallel(fn, items, workers, label):
    done, n, t0, lock = [0], len(items), time.time(), threading.Lock()

    def wrap(x):
        try:
            return fn(x)
        finally:
            with lock:
                done[0] += 1
                if done[0] == n or done[0] % 50 == 0:
                    rate = done[0] / max(time.time() - t0, 0.01)
                    sys.stdout.write(f"\r  {label}: {done[0]}/{n}  ({rate:.0f}/s)   ")
                    sys.stdout.flush()

    if not items:
        return []
    with cf.ThreadPoolExecutor(max_workers=workers) as ex:
        res = list(ex.map(wrap, items))
    say()
    return res


def find_gallery(explicit, cfg, cfg_path):
    """The gallery folder = the one holding START HERE.html (and manifest.json).
    Tries --out, then output_dir from config.json, then the folders above and
    beside this script, so it works from the tools folder on the USB drive too."""
    if explicit:
        return Path(explicit)
    starts = []
    if cfg.get("output_dir"):
        starts.append(Path(cfg["output_dir"]))
    starts += [HERE, cfg_path.resolve().parent, Path.cwd()]
    for s in starts:
        d = s.resolve() if s.exists() else s
        for _ in range(6):
            if (d / "START HERE.html").exists() and ((d / "manifest.json").exists()
                                                     or (d / "gallery" / "data.js").exists()):
                return d
            for sub in ("Gallery", "gallery-root"):
                if (d / sub / "START HERE.html").exists():
                    return d / sub
            if d.parent == d:
                break
            d = d.parent
    return Path(cfg.get("output_dir") or ".")


def manifest_from_datajs(p):
    s = Path(p).read_text(encoding="utf-8-sig")
    i = s.find("=", s.find("window.MANIFEST"))
    return json.loads(s[i + 1:].strip().rstrip(";").strip())


def main():
    ap = argparse.ArgumentParser(description="Refresh gallery info from Immich (read-only).")
    ap.add_argument("--config", default=str(HERE / "config.json"))
    ap.add_argument("--manifest", help="manifest.json to update (default: <output_dir>/manifest.json, else <work_dir>/manifest.json)")
    ap.add_argument("--out", help="gallery folder (default: output_dir from config.json)")
    ap.add_argument("--no-gui", action="store_true", help="ask in the console instead of a window")
    ap.add_argument("--yes", action="store_true", help="no questions: use the defaults plus --with/--without")
    ap.add_argument("--with", dest="with_", default="", help="comma list of options to turn on")
    ap.add_argument("--without", default="", help="comma list of options to turn off")
    ap.add_argument("--dry-run", action="store_true", help="show what would change, write nothing")
    ap.add_argument("--workers", type=int, default=0)
    args = ap.parse_args()

    say(f"Immich gallery refresh v{VERSION}  (read-only towards Immich)")
    cfg_path = Path(args.config)
    cfg = jload(cfg_path)
    if cfg is None:
        sys.exit(f"config.json not found: {cfg_path}")
    key = os.environ.get("IMMICH_API_KEY") or cfg.get("api_key") or ""
    if not key or key.upper().startswith("PASTE"):
        sys.exit("No API key: set IMMICH_API_KEY or put api_key in config.json")
    if not cfg.get("server"):
        sys.exit("config.json has no 'server'")
    out = find_gallery(args.out, cfg, cfg_path)
    work = Path(cfg.get("work_dir") or "_work")
    if not work.is_absolute():
        work = cfg_path.resolve().parent / work
    workers = args.workers or int(cfg.get("workers") or 4)
    workers = max(1, min(workers * 2, 16))       # metadata calls are tiny

    # which manifest(s)
    if args.manifest:
        primary = Path(args.manifest)
        targets = [primary]
    else:
        cands = [out / "manifest.json", work / "manifest.json"]
        targets = [p for p in cands if p.exists()]
        if not targets and (out / "gallery" / "data.js").exists():
            primary = out / "manifest.json"       # rebuilt from data.js, saved next to START HERE.html
            jdump_atomic(manifest_from_datajs(out / "gallery" / "data.js"), primary) if not args.dry_run else None
            targets = [primary]
        if not targets:
            sys.exit(f"No manifest.json found. Looked in {out} and {work}.\n"
                     "Use --out \"E:\\Gallery\" (the folder with START HERE.html).")
        primary = targets[0]
    mf = jload(primary) if primary.exists() else manifest_from_datajs(out / "gallery" / "data.js")
    if not mf or not mf.get("assets"):
        sys.exit(f"{primary} has no assets.")
    mf.setdefault("albums", [])
    mf.setdefault("people", [])
    assets = mf["assets"]
    by_id = {a["id"]: a for a in assets}

    # choices
    sel = {k: d for k, _, d, _ in OPTIONS}
    sel["dry_run"] = args.dry_run
    for k in filter(None, (s.strip() for s in args.with_.split(","))):
        if k not in sel:
            sys.exit(f"Unknown option {k!r}. Use: {', '.join(OPT_KEYS)}")
        sel[k] = True
    for k in filter(None, (s.strip() for s in args.without.split(","))):
        if k not in sel:
            sys.exit(f"Unknown option {k!r}. Use: {', '.join(OPT_KEYS)}")
        sel[k] = False
    if not args.yes:
        info = [f"Gallery: {out}", f"Manifest: {primary}  ({len(assets):,} items)"]
        chosen = None
        if not args.no_gui:
            try:
                chosen = gui_choose(sel, info)
                if chosen is None:
                    sys.exit("Cancelled. Nothing was changed.")
            except SystemExit:
                raise
            except Exception as e:
                say(f"(No window available: {e}. Asking here instead.)")
        if chosen is None:
            chosen = console_choose(sel)
            if chosen is None:
                sys.exit("Cancelled. Nothing was changed.")
        sel = chosen
    dry = sel.get("dry_run")
    picked = [k for k in OPT_KEYS if sel.get(k)]
    if not picked:
        sys.exit("Nothing ticked. Nothing was changed.")
    say(f"\nRefreshing: {', '.join(picked)}{'   (PREVIEW ONLY)' if dry else ''}")

    api = Immich(cfg["server"], key)
    try:
        v = api.json("/server/version")
        say(f"Immich server {v.get('major')}.{v.get('minor')}.{v.get('patch')} at {api.base}")
    except Exception as e:
        sys.exit(f"Cannot reach Immich at {api.base}: {e}")

    report, warnings = [], []
    lock = threading.Lock()

    # ---- 1. asset details ------------------------------------------------
    details, gone = {}, []
    need_details = any(sel[k] for k in ("info", "people", "tags", "new", "missing", "verify", "albums"))
    if need_details:
        say(f"\n[1] Reading details for {len(assets):,} items")
        errs = []

        def get_detail(aid):
            try:
                d = api.json(f"/assets/{aid}")
                with lock:
                    details[aid] = d
            except ApiError as e:
                with lock:
                    (gone if e.code in (400, 404) else errs).append((aid, str(e)))
            except Exception as e:
                with lock:
                    errs.append((aid, str(e)))
        parallel(get_detail, list(by_id), workers, "details")
        if errs:
            warnings.append(f"{len(errs)} item(s) could not be read (first: {errs[0][1]}). They were left as they were.")
            if len(errs) == len(assets):
                sys.exit("Every request failed: " + errs[0][1] + "\nCheck the API key has the asset.read permission.")
        if gone:
            warnings.append(f"{len(gone)} item(s) are no longer in Immich (deleted?). They stay in the gallery.")
    for aid, d in details.items():
        if d.get("isTrashed"):
            gone.append((aid, "in Immich trash"))

    # ---- 2. people list (hidden people, pictures) -----------------------------
    people_by_id, hidden = {}, set()
    if sel["people"] or sel["pictures"]:
        say("\n[2] Reading people")
        try:
            for p in paged_people(api):
                people_by_id[p["id"]] = p
                if p.get("isHidden"):
                    hidden.add(p["id"])
            say(f"  {len(people_by_id):,} people in Immich ({len(hidden)} hidden)")
        except ApiError as e:
            warnings.append(f"People list not available ({e}). The key may lack person.read.")

    # ---- 3. faces --------------------------------------------------------------
    faces_by_asset, faces_ok = {}, False
    if sel["people"]:
        say("\n[3] Reading face boxes")
        probe_id = next(iter(details), None)
        try:
            if probe_id:
                api.json("/faces", {"id": probe_id})
            faces_ok = True
        except ApiError as e:
            warnings.append(f"/faces not available ({e}); using faces embedded in item details "
                            "(older Immich). Give the key face.read for complete face boxes.")
        if faces_ok:
            ferr = []

            def get_faces(aid):
                try:
                    r = api.json("/faces", {"id": aid})
                    with lock:
                        faces_by_asset[aid] = r
                except Exception as e:
                    with lock:
                        ferr.append((aid, str(e)))
            parallel(get_faces, list(details), workers, "faces")
            if ferr:
                warnings.append(f"Face boxes failed for {len(ferr)} item(s); their old people/faces were kept.")

    # ---- 4. albums -------------------------------------------------------------
    album_members, imm_albums, tracked = {}, {}, []
    want_albums = sel["albums"] or sel["new"]
    if want_albums:
        say("\n[4] Reading albums")
        try:
            for a in api.json("/albums") or []:
                imm_albums.setdefault(a["id"], a)
        except ApiError as e:
            warnings.append(f"Albums not available ({e}). The key may lack album.read.")
        by_name = {}
        for a in imm_albums.values():
            by_name.setdefault(a.get("albumName", ""), a)
        # albums already in the gallery, matched by id, else by name
        unmatched = []
        for i, ga in enumerate(mf["albums"]):
            im = imm_albums.get(ga.get("id")) or by_name.get(ga.get("name"))
            if im:
                tracked.append((i, im))
            else:
                unmatched.append(i)
        # renamed in Immich? find the album that holds the same photos
        for i in unmatched:
            ga = mf["albums"][i]
            used = {im["id"] for _, im in tracked}
            mine = set(ga.get("assets") or [])
            best, best_n = None, 0
            for probe in list(mine)[:3]:
                try:
                    cands = [c for c in api.json("/albums", {"assetId": probe}) or [] if c["id"] not in used]
                except ApiError:
                    break
                for c in cands:
                    try:
                        ids, _ = album_asset_ids(api, c)
                    except Exception:
                        continue
                    n = len(mine & set(ids))
                    if n > best_n:
                        best, best_n = imm_albums.get(c["id"], c), n
                if best:
                    break
            if best and best_n >= max(1, len(mine) // 2):
                tracked.append((i, best))
                report.append(f"Album {ga.get('name')!r} is now called {best.get('albumName')!r} in Immich")
            else:
                warnings.append(f"Album {ga.get('name')!r} was not found in Immich; left as it was.")
        # albums ticked in albums.csv that are not in the gallery yet
        new_albums = []
        csv_path = Path(cfg.get("albums_csv") or "albums.csv")
        if not csv_path.is_absolute():
            csv_path = cfg_path.resolve().parent / csv_path
        if csv_path.exists():
            import csv
            have = {im["id"] for _, im in tracked}
            with open(csv_path, encoding="utf-8-sig", newline="") as f:
                for row in csv.DictReader(f):
                    if (row.get("include") or "").strip().lower() in ("x", "y", "yes", "1", "true"):
                        im = by_name.get((row.get("album") or "").strip())
                        if im and im["id"] not in have:
                            new_albums.append(im)
                            have.add(im["id"])
        parent = None
        if cfg.get("parent_album"):
            parent = by_name.get(cfg["parent_album"])
        todo = [im for _, im in tracked] + new_albums + ([parent] if parent and sel["new"] else [])
        aerr = []

        def get_members(im):
            try:
                ids, full = album_asset_ids(api, im)
                with lock:
                    album_members[im["id"]] = ids
                    imm_albums[im["id"]] = dict(imm_albums[im["id"]], **{k: v for k, v in full.items() if k != "assets"})
            except Exception as e:
                with lock:
                    aerr.append((im.get("albumName"), str(e)))
        parallel(get_members, todo, workers, "albums")
        for n, e in aerr:
            warnings.append(f"Could not read album {n!r}: {e}")
        say(f"  {len(tracked)} gallery album(s) found in Immich"
            + (f", {len(new_albums)} newly ticked in albums.csv" if new_albums else ""))
    else:
        new_albums, parent = [], None

    # ---- 5. merge information --------------------------------------------------
    say("\n[5] Updating gallery information")
    cnt = {k: 0 for k in ("desc", "date", "exif", "fav", "people", "faces", "tags", "albums")}
    for aid, d in details.items():
        a = by_id[aid]
        if sel["info"]:
            ex = d.get("exifInfo") or {}
            old_ex = a.get("exifInfo") or a.get("exif") or {}
            new_desc = (ex.get("description") or "").strip()
            old_desc = str(a.get("description") or old_ex.get("description") or "").strip()
            if new_desc != old_desc:
                cnt["desc"] += 1
            a["description"] = new_desc
            if ex and {k: v for k, v in ex.items() if k != "description"} != \
                    {k: v for k, v in old_ex.items() if k != "description"}:
                cnt["exif"] += 1
            if ex:
                a["exifInfo"] = ex
            if bool(a.get("isFavorite")) != bool(d.get("isFavorite")):
                cnt["fav"] += 1
            for k in ("isFavorite", "localDateTime", "fileCreatedAt", "duration", "width", "height"):
                if k in d and d[k] is not None:
                    a[k] = d[k]
            t = taken_of(d)
            if t and str(a.get("takenAt") or "")[:10] != str(t)[:10]:
                cnt["date"] += 1
                a["takenAt"] = t
            if d.get("checksum") and not a.get("immich_sha1_b64"):
                a["immich_sha1_b64"] = d["checksum"]
        if sel["tags"]:
            nt = tag_list(d)
            if sorted(x["value"] for x in nt) != sorted(
                    (t.get("value") or t.get("name")) if isinstance(t, dict) else str(t)
                    for t in (a.get("tags") if isinstance(a.get("tags"), list) else [])):
                cnt["tags"] += 1
            a["tags"] = nt
        if sel["people"]:
            if faces_ok and aid in faces_by_asset:
                ppl, un = people_from_faces(faces_by_asset[aid], hidden)
            elif faces_ok:
                continue                        # face call failed for this one: keep old data
            else:
                ppl, un = people_from_asset(d, hidden)
                # newer servers return no faces here; don't wipe faces we had
                if not any(p.get("faces") for p in ppl) and not un and any(
                        (p or {}).get("faces") for p in a.get("people") or []):
                    keep = {p.get("name") for p in ppl}
                    ppl = [p for p in a["people"] if p and p.get("name") in keep] or ppl
            old_names = sorted({(p or {}).get("name") for p in a.get("people") or []} - {None, ""})
            if old_names != sorted({p["name"] for p in ppl}):
                cnt["people"] += 1
            nf = sum(len(p.get("faces") or []) for p in ppl) + len(un)
            of = sum(len((p or {}).get("faces") or []) for p in a.get("people") or []) + len(a.get("unassignedFaces") or [])
            if nf != of:
                cnt["faces"] += 1
            a["people"] = ppl
            a["unassignedFaces"] = un

    # ---- 6. new and missing media ------------------------------------------------
    out_abs = out.resolve() if out.exists() else out
    candidates, dupes, not_in_parent = [], [], 0
    have_sums = {}
    for a in assets:
        s = a.get("immich_sha1_b64") or (details.get(a["id"]) or {}).get("checksum")
        if s:
            have_sums[s] = a["id"]
    if sel["new"]:
        parent_ids = set(album_members.get(parent["id"], [])) if parent else None
        seen = set()
        for im in [im for _, im in tracked] + new_albums:
            for nid in album_members.get(im["id"], []):
                if nid in by_id or nid in seen:
                    continue
                seen.add(nid)
                if parent_ids is not None and nid not in parent_ids:
                    not_in_parent += 1
                    continue
                candidates.append((nid, im))
        if candidates:
            say(f"\n[6] Checking {len(candidates)} item(s) that are new in your albums")
            cerr = []

            def get_new(c):
                try:
                    d = api.json(f"/assets/{c[0]}")
                    with lock:
                        details[c[0]] = d
                except Exception as e:
                    with lock:
                        cerr.append((c[0], str(e)))
            parallel(get_new, candidates, workers, "new items")
            if cerr:
                warnings.append(f"{len(cerr)} new item(s) could not be read and were skipped.")
            keep = []
            for nid, im in candidates:
                d = details.get(nid)
                if not d or d.get("isTrashed"):
                    continue
                if d.get("checksum") in have_sums:
                    dupes.append((d.get("originalFileName"), by_id.get(have_sums[d["checksum"]], {}).get("path")))
                    continue
                have_sums[d.get("checksum")] = nid
                keep.append((nid, im))
            candidates = keep
        if not_in_parent:
            warnings.append(f"{not_in_parent} new album item(s) are not in the parent album "
                            f"{cfg.get('parent_album')!r}, so they were left out (same rule as the exporter).")

    downloads = []          # (asset dict, is_new)
    album_of = {}
    for i, im in tracked:
        for x in album_members.get(im["id"], []):
            album_of.setdefault(x, im.get("albumName", ""))
    for im in new_albums:
        for x in album_members.get(im["id"], []):
            album_of.setdefault(x, im.get("albumName", ""))
    if candidates:
        tpl, prefix, hits, checked = infer_template(assets, details, album_of)
        if tpl:
            say(f"  New files will be named like existing ones: {tpl.replace('{prefix}', prefix)} "
                f"(matches {hits} of {checked})")
        else:
            tpl = "{prefix}Added " + time.strftime("%Y-%m-%d") + "/{file}"
            say(f"  Could not tell how existing files are named, so new ones go to "
                f"{prefix}Added {time.strftime('%Y-%m-%d')}/")
        taken_rel = {(a.get("path") or "").replace("\\", "/").lower() for a in assets}
        for nid, im in candidates:
            d = details[nid]
            rel = render(tpl, prefix, album_of.get(nid) or im.get("albumName", ""),
                         str(taken_of(d) or ""), d.get("originalFileName") or nid)
            if rel is None:
                rel = render("{prefix}{file}", prefix, "", "", d.get("originalFileName") or nid)
            # same name already on the drive with the same bytes? adopt it, don't download
            if (out / rel).exists() and d.get("checksum") and (out / rel).stat().st_size == \
                    ((d.get("exifInfo") or {}).get("fileSizeInByte") or -1) and sha1_b64(out / rel) == d["checksum"]:
                pass
            else:
                rel = free_path(out, rel, taken_rel)
            taken_rel.add(rel.lower())
            ex = d.get("exifInfo") or {}
            a = {"id": nid, "file": d.get("originalFileName") or nid, "path": rel,
                 "type": d.get("type") or "IMAGE", "takenAt": taken_of(d),
                 "size": ex.get("fileSizeInByte"), "immich_sha1_b64": d.get("checksum"),
                 "description": (ex.get("description") or "").strip(), "exifInfo": ex,
                 "tags": tag_list(d), "isFavorite": d.get("isFavorite"),
                 "localDateTime": d.get("localDateTime"), "duration": d.get("duration"),
                 "added_by_refresh": time.strftime("%Y-%m-%d")}
            if faces_ok:
                try:
                    a["people"], a["unassignedFaces"] = people_from_faces(api.json("/faces", {"id": nid}), hidden)
                except Exception:
                    a["people"], a["unassignedFaces"] = people_from_asset(d, hidden)
            else:
                a["people"], a["unassignedFaces"] = people_from_asset(d, hidden)
            a["_new"] = True
            downloads.append(a)

    if sel["missing"]:
        for a in assets:
            p = a.get("path")
            if p and not (out / p).exists() and a["id"] not in dict(gone):
                downloads.append(a)

    verify_bad = []
    if sel["verify"]:
        have_files = [a for a in assets if a.get("path") and (out / a["path"]).exists()]
        say(f"\n[7] Checking {len(have_files):,} originals against Immich checksums (read-only)")

        def chk(a):
            want = (details.get(a["id"]) or {}).get("checksum") or a.get("immich_sha1_b64")
            if not want:
                return
            try:
                got = sha1_b64(out / a["path"])
            except OSError as e:
                with lock:
                    verify_bad.append((a["path"], f"unreadable: {e}"))
                return
            if got != want:
                with lock:
                    verify_bad.append((a["path"], "differs from Immich"))
        parallel(chk, have_files, max(2, workers // 2), "checked")

    new_count = sum(1 for a in downloads if a.get("_new"))
    miss_count = len(downloads) - new_count
    if downloads:
        total = sum(int((details.get(a["id"]) or {}).get("exifInfo", {}).get("fileSizeInByte") or a.get("size") or 0)
                    for a in downloads)
        say(f"\nTo download: {new_count} new + {miss_count} missing = {len(downloads)} file(s), about {human(total)}")
        try:
            free = shutil.disk_usage(out_abs if out.exists() else out.parent).free
            say(f"Free space on the drive: {human(free)}")
            if total > free:
                warnings.append("Not enough free space for every download; the run will stop when the drive is full.")
        except OSError:
            pass
        if dry:
            for a in downloads[:20]:
                say(f"  would download {a['path']}")
        elif not ask_yes("Download them now?", args.yes):
            say("Skipping downloads.")
            downloads = []

    dl_ok, dl_fail = [], []
    if downloads and not dry:
        say("\n[8] Downloading (existing files are never replaced)")
        out.mkdir(parents=True, exist_ok=True)
        place_lock = threading.Lock()
        got_bytes = [0]

        def fetch(a):
            dest = out / a["path"]
            part = dest.with_name(dest.name + ".part")
            try:
                if dest.exists():
                    if a.get("_new"):
                        a["downloaded"], a["checksum_ok"] = True, True
                        with lock:
                            dl_ok.append(a)     # adopted identical file already on the drive
                    return
                api.download(f"/assets/{a['id']}/original", part,
                             on_bytes=lambda n: got_bytes.__setitem__(0, got_bytes[0] + n))
                want = (details.get(a["id"]) or {}).get("checksum") or a.get("immich_sha1_b64")
                ok = (sha1_b64(part) == want) if want else None
                with place_lock:
                    final = dest
                    if final.exists():          # appeared meanwhile: never overwrite
                        rel = free_path(out, a["path"], set())
                        final, a["path"] = out / rel, rel
                    os.rename(part, final)
                a["downloaded"], a["checksum_ok"] = True, ok
                if ok is False:
                    warnings.append(f"{a['path']}: downloaded file does not match Immich's checksum (kept, check it).")
                with lock:
                    dl_ok.append(a)
            except Exception as e:
                with lock:
                    dl_fail.append((a["path"], str(e)))
        parallel(fetch, downloads, max(1, workers // 2), "files")
        say(f"  transferred {human(got_bytes[0])}")
        for a in dl_ok:
            if a.pop("_new", None):
                assets.append(a)
                by_id[a["id"]] = a
        for a in downloads:
            a.pop("_new", None)

    # ---- 7. album membership -------------------------------------------------------
    if sel["albums"] or (sel["new"] and dl_ok):
        for i, im in tracked:
            ga = mf["albums"][i]
            ids = [x for x in album_members.get(im["id"], []) if x in by_id]
            if im["id"] not in album_members:
                continue
            changed = False
            if sel["albums"]:
                for k_old, v in (("name", im.get("albumName")), ("description", im.get("description") or "")):
                    if v is not None and ga.get(k_old) != v:
                        ga[k_old] = v
                        changed = True
            ga["id"] = im["id"]
            if ga.get("assets") != ids:
                ga["assets"] = ids
                changed = True
            cnt["albums"] += changed
        for im in new_albums:
            ids = [x for x in album_members.get(im["id"], []) if x in by_id]
            if ids and not dry:
                mf["albums"].append({"id": im["id"], "name": im.get("albumName"),
                                     "description": im.get("description") or "", "assets": ids})
                cnt["albums"] += 1
            elif not ids:
                warnings.append(f"Album {im.get('albumName')!r} is ticked in albums.csv but none of its "
                                "items are in the gallery yet. Tick 'Download photos and videos added' to add them.")
        # assets that store album names as text
        names_of = {}
        for ga in mf["albums"]:
            for x in ga.get("assets") or []:
                names_of.setdefault(x, []).append(ga.get("name"))
        for a in assets:
            if isinstance(a.get("albums"), str):
                a["albums"] = ", ".join(names_of.get(a["id"], []))
            elif isinstance(a.get("albums"), list):
                a["albums"] = names_of.get(a["id"], [])

    # ---- 8. people index + pictures -----------------------------------------------
    pic_new = pic_fail = 0
    if sel["people"] or sel["pictures"]:
        old = {p.get("name"): p for p in mf["people"]}
        idx, order = {}, []
        for a in assets:
            for p in a.get("people") or []:
                n = (p or {}).get("name")
                if not n:
                    continue
                if n not in idx:
                    base = dict(old.get(n) or {"name": n})
                    base["assets"] = []
                    idx[n] = base
                    order.append(n)
                e = idx[n]
                e.setdefault("id", p.get("id"))
                if p.get("id") and not e.get("id"):
                    e["id"] = p["id"]
                if a["id"] not in e["assets"]:
                    e["assets"].append(a["id"])
        id_by_name = {}
        for pid, src in people_by_id.items():
            if src.get("name") and not src.get("isHidden"):
                id_by_name.setdefault(src["name"], pid)
        for n, e in idx.items():
            if not e.get("id") or e["id"] not in people_by_id:
                e["id"] = id_by_name.get(n, e.get("id"))
            src = people_by_id.get(e.get("id")) or {}
            if src:
                e["id"] = src["id"]
                for k in ("birthDate", "isFavorite"):
                    if k in src:
                        e[k] = src[k]
        if sel["people"]:
            prev_names = set(old)
            mf["people"] = [idx[n] for n in order]
            added, removed = set(idx) - prev_names, prev_names - set(idx)
            if added:
                report.append(f"People added: {', '.join(sorted(added)[:15])}{' ...' if len(added) > 15 else ''}")
            if removed:
                report.append(f"People no longer in any photo: {', '.join(sorted(n for n in removed if n)[:15])}")
        else:
            for p in mf["people"]:
                if p.get("name") in idx and idx[p["name"]].get("id"):
                    p["id"] = idx[p["name"]]["id"]
        if sel["pictures"] and not dry:
            pdir = out / "gallery" / "people"
            pdir.mkdir(parents=True, exist_ok=True)
            stamps_f = work / "people_pictures.json"
            stamps = jload(stamps_f, {}) or {}
            todo = [p for p in mf["people"] if p.get("id")]
            say(f"\n[9] People pictures for {len(todo)} people")

            def pic(p):
                nonlocal pic_new, pic_fail
                pid = p["id"]
                dest = pdir / f"{pid}.jpg"
                stamp = (people_by_id.get(pid) or {}).get("updatedAt") or ""
                if dest.exists() and stamps.get(pid) == stamp and stamp:
                    p["thumbnail"] = f"gallery/people/{pid}.jpg"
                    return
                part = pdir / f"{pid}.jpg.part"
                try:
                    if part.exists():
                        part.unlink()
                    api.download(f"/people/{pid}/thumbnail", part, tries=2)
                    os.replace(part, dest)          # derived picture, safe to refresh
                    with lock:
                        stamps[pid] = stamp
                        pic_new += 1
                except Exception:
                    with lock:
                        pic_fail += 1
                if dest.exists():
                    p["thumbnail"] = f"gallery/people/{pid}.jpg"
            parallel(pic, todo, workers, "pictures")
            work.mkdir(parents=True, exist_ok=True)
            jdump_atomic(stamps, stamps_f)
            if pic_fail:
                warnings.append(f"{pic_fail} people picture(s) failed (the key may lack person.read).")
        elif sel["pictures"]:
            for p in mf["people"]:
                if p.get("id") and (out / "gallery" / "people" / f"{p['id']}.jpg").exists():
                    p["thumbnail"] = f"gallery/people/{p['id']}.jpg"

    # ---- thumbnails / previews --------------------------------------------------------
    th_new = th_fail = 0
    if (sel["thumbs"] or dl_ok) and not dry:
        need = []
        for a in assets:
            if not sel["thumbs"] and a not in dl_ok:
                continue
            for kind, folder in (("thumbnail", "thumbs"), ("preview", "preview")):
                d = out / "gallery" / folder
                if not (d / f"{a['id']}.jpg").exists() and not (d / f"{a['id']}.webp").exists():
                    need.append((a, kind, d))
        if need:
            say(f"\n[10] Fetching {len(need)} missing thumbnail(s)/preview(s)")

            def th(x):
                nonlocal th_new, th_fail
                a, kind, d = x
                d.mkdir(parents=True, exist_ok=True)
                part = d / f"{a['id']}.part"
                try:
                    if part.exists():
                        part.unlink()
                    _, ctype = api.download(f"/assets/{a['id']}/thumbnail", part, {"size": kind}, tries=2)
                    ext = ".webp" if "webp" in ctype else ".jpg"
                    final = d / f"{a['id']}{ext}"
                    if not final.exists():
                        os.rename(part, final)
                    else:
                        part.unlink()
                    a[kind] = f"gallery/{d.name}/{a['id']}{ext}"
                    with lock:
                        th_new += 1
                except Exception:
                    with lock:
                        th_fail += 1
            parallel(th, need, workers, "thumbnails")

    # ---- write ---------------------------------------------------------------------------
    mf["refreshed"] = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "by": f"immich_refresh.py {VERSION}",
                       "options": picked}

    say("\n" + "=" * 65)
    say("PREVIEW: nothing was written" if dry else "REFRESH FINISHED")
    say("=" * 65)
    lines = []
    if sel["info"]:
        lines += [f"Descriptions changed:  {cnt['desc']}", f"Dates changed:         {cnt['date']}",
                  f"Camera/location changed: {cnt['exif']}", f"Favorites changed:     {cnt['fav']}"]
    if sel["people"]:
        lines += [f"Items with new people: {cnt['people']}", f"Items with new faces:  {cnt['faces']}",
                  f"People in gallery:     {len(mf['people'])}"]
    if sel["pictures"] and not dry:
        lines.append(f"People pictures fetched: {pic_new}")
    if sel["tags"]:
        lines.append(f"Items with new tags:   {cnt['tags']}")
    if sel["albums"]:
        lines.append(f"Albums changed:        {cnt['albums']}")
    if sel["new"]:
        lines.append(f"New items found:       {new_count}" + (f" (+{len(dupes)} duplicates skipped)" if dupes else ""))
    if downloads or dl_fail:
        lines.append(f"Downloaded:            {len(dl_ok)}" + (f", FAILED {len(dl_fail)}" if dl_fail else ""))
    if th_new or th_fail:
        lines.append(f"Thumbnails fetched:    {th_new}" + (f", failed {th_fail}" if th_fail else ""))
    if sel["verify"]:
        lines.append(f"Originals that differ from Immich: {len(verify_bad)}")
    for l in lines + report:
        say("  " + l)
    for p, e in dl_fail[:10]:
        say(f"  FAILED {p}: {e}")
    for p, e in verify_bad[:10]:
        say(f"  CHECK  {p}: {e}")
    for n, p in dupes[:10]:
        say(f"  DUPLICATE skipped: {n} (already on the drive as {p})")
    for w in warnings:
        say("  NOTE  " + w)

    if dry:
        say("\nRun again without 'Preview only' to apply.")
        return

    stamp = time.strftime("%Y%m%d-%H%M%S")
    bdir = work / "backups"
    bdir.mkdir(parents=True, exist_ok=True)
    for i, t in enumerate(targets):
        shutil.copy2(t, bdir / f"manifest-{stamp}-{i}.json")
    dj = out / "gallery" / "data.js"
    if dj.exists():
        shutil.copy2(dj, bdir / f"data-{stamp}.js")
    jdump_atomic(mf, primary)
    for t in targets:
        if t != primary:
            jdump_atomic(merge_into(jload(t), mf), t)
    dest = write_datajs(json.loads(json.dumps(mf)), out, primary.name)
    say(f"\nWROTE  {', '.join(str(t) for t in targets)}")
    say(f"WROTE  {dest} ({dest.stat().st_size:,} bytes)")
    if sel["people"] or (out / "gallery" / "people.js").exists():
        pj = write_peoplejs(mf, out)
        say(f"WROTE  {pj}")
    say(f"Backup of the old files: {bdir}")
    log = work / "refresh_report.txt"
    with open(log, "a", encoding="utf-8") as f:
        f.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')}  options: {', '.join(picked)}\n")
        for l in lines + report + [f"FAILED {p}: {e}" for p, e in dl_fail] + \
                [f"CHECK {p}: {e}" for p, e in verify_bad] + [f"NOTE {w}" for w in warnings]:
            f.write(l + "\n")
    say(f"Report: {log}")
    say("\nReopen the gallery (or press Ctrl+F5) to see the changes.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        say("\nStopped. Nothing half-written: manifest and data.js are only saved at the end.")
        sys.exit(1)
