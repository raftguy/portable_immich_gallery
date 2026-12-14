#!/usr/bin/env python3
"""
immich_export_v3_1.py

Fast, resumable, retry-safe download runner for immich_export.py.

v3 -> v3.1 fixes
----------------
1. RESUME: interrupted downloads continue with an HTTP Range request against
   the existing .part file instead of restarting from byte 0. This is the big
   one for multi-gigabyte .MOV files.
2. NO RETRY STORM: retries are logged, permanent HTTP errors are not retried,
   ENOSPC aborts immediately, and .part files are kept on failure.
3. REAL PROGRESS: per-file bytes + percent + MB/s + byte-based ETA (v3's ETA
   was asset-rate based, which is meaningless during one large file).
4. --v3-only SUBSTR : process just the assets whose filename matches.
5. Startup no longer deletes .part files (that destroyed resumable progress).

Keep immich_export.py in the same folder.

USAGE
    python immich_export_v3_1.py download
    python immich_export_v3_1.py download --v3-only IMG_0001      # just that file
    python immich_export_v3_1.py download --v3-only .MOV --v3-tries 8
    python immich_export_v3_1.py download --v3-verify             # slow full sha256
    python immich_export_v3_1.py download --v3-sample 500
    python immich_export_v3_1.py download --v3-workers 8
    python immich_export_v3_1.py download --v3-clean-part         # wipe partials
"""

import base64
import concurrent.futures as cf
import errno
import hashlib
import http.client
import os
import random
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import immich_export as exporter

_jload = getattr(exporter, "jload")
_jdump = getattr(exporter, "jdump")
_human = getattr(exporter, "human", lambda n: f"{n} bytes")
_xmp_for = getattr(exporter, "xmp_for", lambda a: "")

TRANSIENT = (
    urllib.error.URLError,
    TimeoutError,
    ConnectionError,
    http.client.HTTPException,
    OSError,
    ValueError,
)
PERMANENT_HTTP = {400, 401, 403, 404, 405, 409, 410, 451}


def mb(n):
    n = float(n or 0)
    for unit in ("B", "K", "M", "G", "T"):
        if n < 1024 or unit == "T":
            return f"{n:.1f}{unit}" if unit != "B" else f"{int(n)}B"
        n /= 1024
    return f"{n:.1f}T"


# ---------------------------------------------------------------------------
# Flags
# ---------------------------------------------------------------------------

class Options:
    verify = False
    sample = 0
    workers = None
    retries = 1           # extra passes (v3 defaulted to 2)
    tries = 4             # attempts per file (resume makes these cheap)
    timeout = 300
    force = False
    clean_part = False
    only = ""


def parse_v3_flags(argv):
    opt = Options()
    rest = []
    i = 0
    take = lambda a, i: (argv[i + 1], i + 1) if i + 1 < len(argv) else (None, i)

    while i < len(argv):
        a = argv[i]
        if a == "--v3-verify":
            opt.verify = True
        elif a == "--v3-force":
            opt.force = True
        elif a == "--v3-clean-part":
            opt.clean_part = True
        elif a.startswith("--v3-workers="):
            opt.workers = int(a.split("=", 1)[1])
        elif a == "--v3-workers":
            opt.workers, i = take(a, i)
        elif a.startswith("--v3-tries="):
            opt.tries = int(a.split("=", 1)[1])
        elif a == "--v3-tries":
            opt.tries, i = take(a, i)
        elif a.startswith("--v3-timeout="):
            opt.timeout = int(a.split("=", 1)[1])
        elif a == "--v3-timeout":
            opt.timeout, i = take(a, i)
        elif a.startswith("--v3-retries="):
            opt.retries = int(a.split("=", 1)[1])
        elif a == "--v3-retries":
            opt.retries, i = take(a, i)
        elif a.startswith("--v3-sample="):
            opt.sample = int(a.split("=", 1)[1])
        elif a == "--v3-sample":
            opt.sample, i = take(a, i)
        elif a.startswith("--v3-only="):
            opt.only = a.split("=", 1)[1]
        elif a == "--v3-only":
            opt.only, i = take(a, i)
            if opt.only is None:
                opt.only = ""
        else:
            rest.append(a)
        if opt.workers is not None and isinstance(opt.workers, str):
            opt.workers = int(opt.workers)
        if isinstance(opt.tries, str):
            opt.tries = int(opt.tries)
        if isinstance(opt.timeout, str):
            opt.timeout = int(opt.timeout)
        if isinstance(opt.retries, str):
            opt.retries = int(opt.retries)
        if isinstance(opt.sample, str):
            opt.sample = int(opt.sample)
        i += 1

    for name in ("workers", "tries", "timeout", "retries", "sample"):
        v = getattr(opt, name)
        setattr(opt, name, int(v) if v not in (None, "") else (0 if name != "workers" else None))
    return opt, rest


# ---------------------------------------------------------------------------
# Logging (this is how you see retries instead of guessing)
# ---------------------------------------------------------------------------

class Logger:
    def __init__(self, path=None):
        self.lock = threading.Lock()
        self.fh = open(path, "a", encoding="utf-8", buffering=1) if path else None
        self.path = path

    def log(self, msg):
        line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
        with self.lock:
            if self.fh:
                self.fh.write(line + "\n")


# ---------------------------------------------------------------------------
# Progress: asset bar + per-file byte progress
# ---------------------------------------------------------------------------

class DownloadProgress:

    def __init__(self, total, width=26):
        self.total = max(total, 0)
        self.width = width
        self.completed = 0
        self.skipped = 0
        self.downloaded = 0
        self.lock = threading.Lock()
        self.started = time.time()
        self.last_render = 0.0
        self.last_length = 0
        self.files = {}      # aid -> dict
        self.order = []
        self.active_note = {}

    def set_file(self, aid, name, total=None):
        with self.lock:
            self.files[aid] = {"name": name, "done": 0, "total": total,
                               "t0": time.time()}
            if aid not in self.order:
                self.order.append(aid)

    def file_bytes(self, aid, name, done, total=None):
        with self.lock:
            f = self.files.get(aid)
            if not f:
                f = self.files[aid] = {"name": name, "done": 0, "total": total,
                                       "t0": time.time()}
                self.order.append(aid)
            f["done"] = done
            if total:
                f["total"] = total
            f["name"] = name
            now = time.time()
            if now - self.last_render >= 0.15:
                self._render()

    def note(self, aid, text):
        with self.lock:
            self.active_note[aid] = text
            now = time.time()
            if now - self.last_render >= 0.15:
                self._render()

    def done(self, aid, skipped=False):
        with self.lock:
            self.active_note.pop(aid, None)
            self.files.pop(aid, None)
            if aid in self.order:
                self.order.remove(aid)
            self.completed += 1
            self.skipped += 1 if skipped else 0
            self.downloaded += 0 if skipped else 1
            self._render(force=True)

    def _render(self, force=False):
        now = time.time()
        if not force and now - self.last_render < 0.15:
            return
        self.last_render = now

        elapsed = max(now - self.started, 0.001)
        pct = self.completed / self.total if self.total else 1.0
        filled = min(self.width, int(self.width * pct))
        bar = "#" * filled + "-" * (self.width - filled)

        # focus = most recent file that has reported bytes
        focus = None
        for aid in reversed(self.order):
            f = self.files.get(aid)
            if f and f["done"]:
                focus = f
                break

        tail = ""
        if focus:
            rate = focus["done"] / max(now - focus["t0"], 0.001)
            if focus.get("total"):
                p = min(100.0, focus["done"] / focus["total"] * 100)
                left = max(focus["total"] - focus["done"], 0)
                eta = (f" ETA {int(left // rate // 60)}m{int((left / rate) % 60):02d}s"
                       if rate > 0 else "")
                tail = (f" | {focus['name']} "
                        f"{mb(focus['done'])}/{mb(focus['total'])} ({p:.0f}%)"
                        f" @{mb(rate)}/s{eta}")
            else:
                tail = f" | {focus['name']} {mb(focus['done'])} @{mb(rate)}/s"

        if self.completed >= self.total:
            eta = "done"
        elif self.completed:
            left = elapsed / self.completed * (self.total - self.completed)
            eta = f" ETA {int(left // 60)}m{int(left % 60):02d}s"
        else:
            eta = " ETA ?"

        line = (f"\r[{bar}] {pct * 100:5.1f}% {self.completed}/{self.total} "
                f"(new {self.downloaded}, had {self.skipped}){eta}{tail}")
        line = line[:200]

        sys.stdout.write(line + " " * max(0, self.last_length - len(line)))
        sys.stdout.flush()
        self.last_length = len(line)

    def close(self):
        with self.lock:
            self._render(force=True)
            sys.stdout.write("\n")
            sys.stdout.flush()


# ---------------------------------------------------------------------------
# Download: single stream, incremental hashes, Range resume
# ---------------------------------------------------------------------------

def download_with_progress(self, path, dest, params=None, tries=3,
                           on_chunk=None, on_meta=None, log=None,
                           timeout=300):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")

    last_error = None

    for attempt in range(1, tries + 1):
        have = part.stat().st_size if part.exists() else 0
        if log and have:
            log.log(f"  {dest.name}: attempt {attempt}/{tries}, "
                    f"resuming from {mb(have)}")

        try:
            req = self._request(path, params)
            if have:
                req.add_header("Range", f"bytes={have}-")

            resp = urllib.request.urlopen(req, timeout=timeout)
            status = getattr(resp, "status", None) or resp.getcode()
            crange = resp.headers.get("Content-Range", "") or ""

            if have and status == 206:
                mode = "ab"
                try:
                    total = int(crange.rsplit("/", 1)[1])
                except Exception:
                    total = None
            else:
                if have:
                    if log:
                        log.log(f"  {dest.name}: server ignored Range "
                                f"(status {status}) - restarting from 0")
                have = 0
                mode = "wb"
                cl = resp.headers.get("Content-Length")
                total = int(cl) if cl and cl.isdigit() else None

            if on_meta:
                on_meta(have, total, status)

            h1 = hashlib.sha1()
            h2 = hashlib.sha256()

            # Re-hash the bytes we already have so a resumed file still gets
            # a correct checksum without re-downloading them.
            if have:
                with open(part, "rb") as pf:
                    while True:
                        b = pf.read(1 << 20)
                        if not b:
                            break
                        h1.update(b)
                        h2.update(b)

            size = have
            with resp, open(part, mode) as f:
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
                    h1.update(chunk)
                    h2.update(chunk)
                    size += len(chunk)
                    if on_chunk:
                        on_chunk(size, total)

            if size == 0:
                raise ValueError("empty response body")

            os.replace(part, dest)
            return {
                "sha1_b64": base64.b64encode(h1.digest()).decode(),
                "sha256": h2.hexdigest(),
                "size": size,
                "ctype": "",
            }

        except urllib.error.HTTPError as e:
            if e.code in PERMANENT_HTTP:
                raise RuntimeError(f"HTTP {e.code} for {path} (not retrying)") from e
            last_error = e
        except TRANSIENT as e:
            if isinstance(e, OSError) and getattr(e, "errno", None) == errno.ENOSPC:
                raise RuntimeError(
                    f"OUT OF DISK SPACE writing {dest}"
                ) from e
            last_error = e

        # Deliberately KEEP the .part file so the next attempt resumes.
        if attempt < tries:
            if log:
                log.log(f"  {dest.name}: attempt {attempt}/{tries} failed "
                        f"({type(last_error).__name__}: {last_error}) "
                        f"- keeping {mb(have)}, retrying in {attempt * 3}s")
            time.sleep(min(15, attempt * 3))

    raise last_error if last_error else RuntimeError("download failed")


# ---------------------------------------------------------------------------
# Optional verification (never used unless asked for)
# ---------------------------------------------------------------------------

def calculate_hashes(path):
    h1, h2, size = hashlib.sha1(), hashlib.sha256(), 0
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h1.update(chunk); h2.update(chunk); size += len(chunk)
    return {"sha1_b64": base64.b64encode(h1.digest()).decode(),
            "sha256": h2.hexdigest(), "size": size, "ctype": ""}


def expected_size(asset):
    for k in ("size", "immich_size", "file_size", "original_size"):
        v = asset.get(k)
        if isinstance(v, int) and v > 0:
            return v
    return None


def decide_skip(dest, saved_hash, asset, want_verify):
    """Trust an existing file WITHOUT reading it, unless verify is on."""
    if not dest.exists():
        return False, None, "missing"
    try:
        on_disk = dest.stat().st_size
    except OSError:
        return False, None, "stat failed"
    if on_disk == 0:
        return False, None, "empty file"

    if saved_hash and saved_hash.get("size") == on_disk:
        if not want_verify:
            return True, saved_hash, "record"
        actual = calculate_hashes(dest)
        return (True, actual, "verified") if actual["sha256"] == saved_hash.get("sha256") \
            else (False, None, "sha256 mismatch")

    exp = expected_size(asset)
    if exp is None or exp == on_disk:
        if not want_verify:
            return True, {"size": on_disk, "sha256": None, "sha1_b64": None,
                          "ctype": "", "partial": True}, "size-only"
        actual = calculate_hashes(dest)
        sha1 = asset.get("immich_sha1_b64")
        if sha1 and actual["sha1_b64"] == sha1:
            return True, actual, "verified-sha1"
        return (True, actual, "verified") if not sha1 else (False, None, "sha1 mismatch")

    return False, None, f"size {on_disk} != expected {exp}"


# ---------------------------------------------------------------------------
# Command
# ---------------------------------------------------------------------------

def cmd_download_v3(cfg, c, fresh):

    opt, _ = parse_v3_flags(sys.argv[1:])
    workers = opt.workers or cfg.get("workers", 4) or 4

    mf = _jload(cfg["work_dir"] / "manifest.json")
    if not mf:
        sys.exit("No manifest yet - run: python immich_export.py manifest")

    out = cfg["output_dir"]
    out.mkdir(parents=True, exist_ok=True)

    hashes_file = cfg["work_dir"] / "hashes.json"
    hashes = _jload(hashes_file, {}) or {}
    log = Logger(cfg["work_dir"] / "export_v3.log")

    assets = mf["assets"]
    if not assets:
        sys.exit("Manifest contains no assets.")

    if opt.only:
        needle = opt.only.lower()
        assets = [a for a in assets
                  if needle in a.get("file", "").lower()
                  or needle in a.get("path", "").lower()]
        if not assets:
            sys.exit(f"--v3-only {opt.only!r} matched nothing.")
        print(f"Filtered to {len(assets)} asset(s) matching {opt.only!r}")

    # Partial files are now assets-to-resume, not garbage.
    parts = list(out.rglob("*.part"))
    if opt.clean_part:
        for p in parts:
            try:
                p.unlink()
            except OSError:
                pass
        parts = []
    if parts:
        print(f"Resuming {len(parts)} partial file(s): "
              + ", ".join(f"{p.name} ({mb(p.stat().st_size)})" for p in parts[:3]))

    lock = threading.Lock()
    failures = []
    stats = {"skipped": 0, "downloaded": 0, "resumed": 0,
             "repaired": 0, "verified": 0, "mismatch": 0, "bytes": 0}

    progress = DownloadProgress(len(assets))

    persist_lock = threading.Lock()
    last_flush = [0.0]

    def flush_hashes(force=False):
        now = time.time()
        if not force and now - last_flush[0] < 5.0:
            return
        with persist_lock:
            now = time.time()
            if not force and now - last_flush[0] < 5.0:
                return
            last_flush[0] = now
            try:
                _jdump(hashes, hashes_file)
            except Exception:
                pass

    def remember(aid, h):
        with lock:
            old = hashes.get(aid)
            if not old or (old.get("partial") and not h.get("partial")):
                hashes[aid] = h
        flush_hashes()

    sample_ids = set()
    if opt.sample:
        random.seed(20240607)
        sample_ids = set(random.sample([a["id"] for a in assets],
                                       min(opt.sample, len(assets))))

    def on_meta(have, total, status, aid=None, fname=""):
        progress.set_file(aid, fname, total)
        if have:
            with lock:
                stats["resumed"] += 1
                stats["bytes"] += have
            log.log(f"  {fname}: resuming {mb(have)} of "
                    f"{mb(total) if total else '?'} (HTTP {status})")

    def process(a):
        aid = a["id"]
        dest = out / a["path"]
        fname = a.get("file", aid)

        try:
            with lock:
                saved_hash = hashes.get(aid)

            want_verify = opt.verify or aid in sample_ids
            h, skipped = None, False

            if dest.exists() and not (fresh or opt.force):
                progress.note(aid, f"{fname}: checking")
                skip, rec, reason = decide_skip(dest, saved_hash, a, want_verify)
                if skip:
                    skipped = True
                    if rec and not rec.get("partial"):
                        stats["verified"] += 1
                        h = rec
                    else:
                        with lock:
                            if aid not in hashes:
                                hashes[aid] = {"size": rec["size"], "sha256": None,
                                               "sha1_b64": None, "ctype": "",
                                               "partial": True}
                    a["downloaded"] = True
                    a["checksum_ok"] = None
                    progress.note(aid, f"{fname}: have it (skipped)")
                else:
                    with lock:
                        stats["repaired"] += 1
                    log.log(f"  {fname}: {reason} -> re-downloading")
                    try:
                        dest.unlink()
                    except OSError:
                        pass

            if not skipped:
                progress.set_file(aid, fname)
                base = [dest.stat().st_size if dest.with_name(dest.name + ".part").exists()
                        and not dest.exists() else 0]

                def on_chunk(n, total, aid=aid, fname=fname):
                    with lock:
                        stats["bytes"] = stats["bytes"]  # no-op guard
                    progress.file_bytes(aid, fname, n, total)

                def _meta(have, total, status, aid=aid, fname=fname):
                    on_meta(have, total, status, aid, fname)

                h = c.download(
                    f"/assets/{aid}/original",
                    dest,
                    on_chunk=on_chunk,
                    on_meta=_meta,
                    log=log,
                    timeout=opt.timeout,
                    tries=opt.tries,
                )
                remember(aid, h)
                with lock:
                    stats["downloaded"] += 1
                a["downloaded"] = True
                sha1 = a.get("immich_sha1_b64")
                a["checksum_ok"] = (h["sha1_b64"] == sha1) if sha1 else None
                if a["checksum_ok"] is False:
                    with lock:
                        stats["mismatch"] += 1
                    log.log(f"  {fname}: SHA1 MISMATCH vs Immich")

            if cfg.get("thumbnails"):
                for kind, folder in (("thumbnail", "thumbs"), ("preview", "preview")):
                    base_dir = out / "gallery" / folder
                    jpg = base_dir / f"{aid}.jpg"
                    webp = base_dir / f"{aid}.webp"
                    if jpg.exists() or webp.exists():
                        continue
                    progress.note(aid, f"{fname}: {kind}")
                    try:
                        r = c.download(f"/assets/{aid}/{kind}", jpg, {"size": kind},
                                       on_chunk=lambda n, t, aid=aid, fname=fname,
                                       kind=kind: progress.file_bytes(
                                           aid, f"{fname}:{kind}", n, t),
                                       on_meta=lambda have, total, status,
                                                 aid=aid, fname=fname, kind=kind:
                                           on_meta(have, total, status, aid,
                                                   f"{fname}:{kind}"),
                                       log=log, timeout=opt.timeout,
                                       tries=opt.tries)
                        if "webp" in (r.get("ctype") or ""):
                            os.replace(jpg, jpg.with_suffix(".webp"))
                    except Exception as e:
                        with lock:
                            failures.append((aid, fname, f"{kind}: {e!r}"))
                        log.log(f"  {fname}: {kind} failed: {e!r}")

            if cfg.get("write_sidecars") and _xmp_for:
                side = out / (a["path"] + ".xmp")
                if not side.exists():
                    progress.note(aid, f"{fname}: writing XMP")
                    side.parent.mkdir(parents=True, exist_ok=True)
                    side.write_text(_xmp_for(a), encoding="utf-8")

        except Exception as e:
            a["downloaded"] = False
            with lock:
                failures.append((aid, a.get("file", aid), repr(e)))
            log.log(f"  {a.get('file', aid)}: FAILED {e!r}")

        finally:
            progress.done(aid, skipped=skipped)

    t0 = time.time()
    print()
    print("=" * 65)
    print("IMMICH EXPORT V3.1")
    print("=" * 65)
    print(f"Assets:      {len(assets)}")
    print(f"Workers:     {workers}")
    print(f"Output:      {out}")
    print(f"Log:         {log.path or '(none)'}")
    print(f"Verify:      {'FULL' if opt.verify else ('sample=' + str(opt.sample) if opt.sample else 'off (stat only)')}")
    print(f"Resume:      on (Range requests, tries={opt.tries}, timeout={opt.timeout}s)")
    print()
    print("Starting...")
    print()
    log.log(f"=== run start: {len(assets)} assets, workers={workers}, "
            f"tries={opt.tries}, timeout={opt.timeout}, verify={opt.verify} ===")

    try:
        pending = list(assets)
        for pass_no in range(1, opt.retries + 2):
            if not pending:
                break
            if pass_no > 1:
                with lock:
                    failures.clear()
                print(f"\nRetry pass {pass_no - 1}: {len(pending)} asset(s)")
                log.log(f"=== retry pass {pass_no - 1}: {len(pending)} asset(s) ===")
                time.sleep(2 * (pass_no - 1))
            with cf.ThreadPoolExecutor(max_workers=workers) as ex:
                futs = [ex.submit(process, a) for a in pending]
                for f in cf.as_completed(futs):
                    f.result()
            with lock:
                pending = [a for a in assets if not a.get("downloaded")]
    except KeyboardInterrupt:
        print("\n\nInterrupted - flushing. Part files are kept, so re-run to resume.")
        log.log("=== interrupted by user ===")
    finally:
        flush_hashes(force=True)
        progress.close()

    for a in assets:
        for kind, folder in (("thumbnail", "thumbs"), ("preview", "preview")):
            for ext in (".jpg", ".webp"):
                if (out / "gallery" / folder / f"{a['id']}{ext}").exists():
                    a[kind] = f"gallery/{folder}/{a['id']}{ext}"

    _jdump(mf, out / "manifest.json")
    _jdump(hashes, hashes_file)

    lines, unchecked = [], 0
    for a in assets:
        h = hashes.get(a["id"]) or {}
        if a.get("downloaded") and h.get("sha256"):
            lines.append(f"{h['sha256']} *{a['path']}")
        elif a.get("downloaded"):
            unchecked += 1
    (out / "SHA256SUMS").write_text("\n".join(lines) + "\n", encoding="utf-8")

    bad = [a for a in assets if a.get("checksum_ok") is False]
    missing = [a for a in assets if not a.get("downloaded")]
    elapsed = time.time() - t0

    with lock:
        snap = list(failures)
        got = stats["bytes"]

    print()
    print("=" * 65)
    print("EXPORT FINISHED")
    print("=" * 65)
    print(f"Completed:           {len(assets) - len(missing)}/{len(assets)}")
    print(f"Skipped (already had): {stats['skipped']}")
    print(f"Newly downloaded:    {stats['downloaded']}")
    print(f"Resumed partials:    {stats['resumed']}")
    print(f"Re-downloaded (bad): {stats['repaired']}")
    print(f"Verified this run:   {stats['verified']}")
    print(f"Checksum mismatches: {len(bad)}")
    print(f"Still missing:       {len(missing)}")
    print(f"Transferred:         ~{mb(got)}")
    print(f"Time taken:          {elapsed:.0f} seconds")
    if snap:
        print(f"\nErrors ({len(snap)}):")
        for aid, fname, err in snap[:20]:
            print("  FAILED:", fname, err)
    for a in bad[:20]:
        print("  CHECKSUM MISMATCH:", a.get("file"))

    _jdump(snap, cfg["work_dir"] / "failures.json")
    _jdump([{"id": a["id"], "file": a.get("file"), "path": a["path"]} for a in missing],
           cfg["work_dir"] / "missing.json")
    log.log(f"=== run end: {elapsed:.0f}s, missing={len(missing)}, "
            f"mismatch={len(bad)}, errors={len(snap)} ===")

    print()
    print(f"Output folder: {out}")
    print(f"Hash database: {hashes_file}")
    print(f"Missing list:  {cfg['work_dir'] / 'missing.json'}")
    print()


# ---------------------------------------------------------------------------

_opt, _remaining = parse_v3_flags(sys.argv[1:])
sys.argv = [sys.argv[0]] + _remaining

exporter.Immich.download = download_with_progress
exporter.cmd_download = cmd_download_v3

if __name__ == "__main__":
    exporter.main()
