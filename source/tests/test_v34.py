"""In-app refresh against an Immich 3.4-style mock with real image bytes: low-res / broken / missing
thumbnails decided by content, full-size copies for originals a browser can't draw, Done-screen counts,
and that the app's server keeps answering while a refresh runs."""
import json, struct, subprocess, sys, threading, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
src = (HERE / "run_tests.py").read_text()
exec(src[:src.index("\nfor mode in")])
src2 = (HERE / "test_app.py").read_text()
exec(src2[src2.index("def call("):src2.index("INFO = ")])
APP = HERE.parent / "app"
fails = []


def jpeg(w, h, tag=b""):
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, h, w, 3) + b"\x01\x22\x00\x02\x11\x01\x03\x11\x01"
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + sof + tag + b"\xff\xd9"


def webp(w, h):
    body = b"VP8X" + struct.pack("<I", 10) + b"\x00" * 4 + (w - 1).to_bytes(3, "little") + (h - 1).to_bytes(3, "little")
    return b"RIFF" + struct.pack("<I", len(body) + 4) + b"WEBP" + body


L1 = lambda b: b.decode("latin1")
ORIG = {"j1": (jpeg(4000, 3000, b"photo-j1"), "image/jpeg", "j1.jpg"),
        "h1": (b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic-bytes", "image/heic", "h1.heic"),
        "r1": (b"FUJIFILMCCD-RAW 0201FF383501-raw-bytes", "image/x-fuji-raf", "r1.raf"),
        "t1": (b"II*\x00tiff-bytes-here", "image/tiff", "t1.tif"),
        "p1": (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", 800, 600) + b"png", "image/png", "p1.png")}
st = {"assets": {}, "content": {}, "people": {"pp": {"id": "pp", "name": "Person C", "isHidden": False, "updatedAt": "1"}},
      "faces": {"j1": [{"id": "f", "boundingBoxX1": 1, "boundingBoxY1": 1, "boundingBoxX2": 9, "boundingBoxY2": 9,
                        "imageWidth": 100, "imageHeight": 100, "personId": "pp"}]},
      "albums": {"al": {"albumName": "Fam", "assets": list(ORIG)}}, "fullsize": ["h1", "t1"]}   # r1: Immich has no full-size image
for aid, (b, mime, fn) in ORIG.items():
    st["content"][aid] = L1(b)
    st["assets"][aid] = {"id": aid, "originalFileName": fn, "originalMimeType": mime, "type": "IMAGE", "isTrashed": False,
                         "localDateTime": "2024-01-01T00:00:00.000Z", "fileCreatedAt": "2024-01-01T00:00:00.000Z", "thumbhash": "th-" + aid,
                         "exifInfo": {"exifImageWidth": 800 if aid == "p1" else 6000, "exifImageHeight": 600 if aid == "p1" else 4000, "description": ""}, "tags": []}

root = T / "g34"
import shutil
shutil.rmtree(root, ignore_errors=True)
out = root / "Gallery Files"
for d in ("library/Fam", "gallery/thumbs", "gallery/preview", "tools/gallery-app"):
    (out / d).mkdir(parents=True)
(out / "START HERE.html").write_text("x")
mf = {"assets": [], "albums": [{"name": "Fam", "assets": list(ORIG)}], "people": [{"name": "Person C", "assets": ["j1"]}]}
for aid, (b, mime, fn) in ORIG.items():
    (out / "library/Fam" / fn).write_bytes(b)
    mf["assets"].append({"id": aid, "file": fn, "path": "library/Fam/" + fn, "type": "IMAGE", "takenAt": "2024-01-01"})
# what the exporter left behind:
(out / "gallery/thumbs/j1.jpg").write_bytes(webp(375, 250))                 # webp saved as .jpg: fine (content decides)
(out / "gallery/preview/j1.jpg").write_bytes(jpeg(1440, 1080))              # good
(out / "gallery/thumbs/h1.jpg").write_bytes(webp(375, 250))
(out / "gallery/preview/h1.jpg").write_bytes(webp(375, 250))                # LOW-RES: a thumbnail saved as the preview
(out / "gallery/thumbs/r1.jpg").write_bytes(jpeg(160, 120))                 # fine
(out / "gallery/preview/r1.jpg").write_bytes(jpeg(1440, 960)[:40])          # BROKEN: cut off
(out / "gallery/thumbs/t1.jpg").write_bytes(ORIG["t1"][0])                  # BROKEN: TIFF bytes
(out / "gallery/thumbs/p1.webp").write_bytes(webp(375, 250))
(out / "gallery/preview/p1.jpg").write_bytes(jpeg(800, 600))                # small original (800px): preview is fine
(out / "manifest.json").write_text(json.dumps(mf))
(out / "gallery/data.js").write_text("window.MANIFEST = " + json.dumps(mf) + ";")

PORT, GP = 18400, 18401
sf = T / "s34.json"; sf.write_text(json.dumps(st)); LOGF = T / "l34.txt"; LOGF.unlink(missing_ok=True)
mock = subprocess.Popen([sys.executable, str(HERE / "mock_immich.py"), str(PORT), "v3", str(sf), str(LOGF)])
node = subprocess.Popen(["node", "-e", f"require({json.dumps(str(APP / 'server.js'))}).startServer({{root:{json.dumps(str(out))},port:{GP},settingsDir:{json.dumps(str(T / 's34set'))}}})"])
time.sleep(1.2)
S = f"http://127.0.0.1:{PORT}"
ALL = {"info": True, "people": True, "pictures": True, "albums": True, "tags": True, "thumbs": True, "full": True}
try:
    c, a = call(GP, "available")
    check(a["options"]["thumbs"][1] is True and a["options"]["full"][1] is True, "thumbs + full-size ticked by default")
    lib = tree_hash(out / "library")

    call(GP, "start", {"server": S, "key": "testkey", "options": ALL, "dryRun": True}); s = wait(GP)
    txt = "\n".join(s["summary"]); print(txt)
    check("Thumbnails and previews: 4 would be fetched (1 missing, 2 broken or not viewable, 1 too low-resolution, 0 changed in Immich)" in txt, "preview: thumbnail counts by reason")
    check("4 thumbnails and 2 previews already fine" in txt, "preview: counts of good files")
    check("Full-size copies for photos a browser can't show: 3 would be fetched" in txt and "2 don't need one" in txt, "preview: full-size decided by original's bytes (HEIC, RAF, TIF yes; JPEG, PNG no)")
    check("People pictures: 1 would be fetched (1 missing, 0 changed in Immich), 0 already up to date" in txt, "preview: people pictures")

    # a real run, polling the server the whole time to prove it stays responsive
    lat, stop = [], [False]
    def ping():
        while not stop[0]:
            t0 = time.time()
            try: urllib.request.urlopen(f"http://127.0.0.1:{GP}/api/ping", timeout=10).read()
            except Exception: lat.append(99)
            lat.append(time.time() - t0); time.sleep(0.05)
    th = threading.Thread(target=ping); th.start()
    call(GP, "start", {"server": S, "key": "testkey", "options": ALL}); s = wait(GP, answer_confirm=True)
    stop[0] = True; th.join()
    txt = "\n".join(s["summary"]); print(txt); print("notes:", s["warnings"])
    check(s["state"] == "done", f"run finished {s.get('error')}")
    check("Thumbnails and previews: 4 fetched of 4 needed" in txt, "Done screen: thumbnail counts")
    check("Full-size copies for photos a browser can't show: 2 fetched" in txt, "Done screen: full-size counts")
    check("Immich has no full-size image for 1 photo(s)" in txt, "Done screen: says which photos Immich has no full-size image for (fell back to preview)")
    check("People pictures: 1 fetched" in txt, "Done screen: people picture counts")
    check(max(lat) < 2, f"app server stayed responsive (slowest ping {max(lat):.2f}s)")
    check(tree_hash(out / "library") == lib, "originals untouched")
    M = load_datajs(out); A = {x["id"]: x for x in M["assets"]}
    check(A["h1"]["preview"].startswith("gallery/preview/h1") and A["h1"]["full"] == "gallery/full/h1.jpg", "HEIC: preview replaced, full-size copy linked")
    check("full" not in A["r1"] and A["r1"]["preview"] == "gallery/preview/r1.jpg", "RAF: broken preview replaced, no fake full-size copy")
    check(A["t1"]["thumbnail"] == "gallery/thumbs/t1.webp" and not (out / "gallery/thumbs/t1.jpg").exists(), "TIF: TIFF-bytes thumbnail replaced by a real one")
    check("full" not in A["j1"] and "full" not in A["p1"], "JPEG/PNG: no full-size copy")
    check(not list((out / "gallery").rglob("*.part")), "no .part files")

    call(GP, "start", {"server": S, "key": "testkey", "options": ALL, "dryRun": True}); s = wait(GP)
    txt = "\n".join(s["summary"]); print(txt)
    check("Thumbnails and previews: 0 would be fetched" in txt and "Full-size copies for photos a browser can't show: 0 would be fetched" in txt
          and "Skipped 1 photo(s) Immich had no full-size image for last time" in txt, "second preview: nothing left; the photo without a full-size image isn't retried")
    check("People pictures: 0 would be fetched (0 missing, 0 changed in Immich), 1 already up to date" in txt, "people pictures up to date")
finally:
    node.terminate(); mock.terminate()

# ---- Immich set to a small preview size: fetched once, then not flagged again (no endless refetching)
st["preview_size"] = 720; sf.write_text(json.dumps(st))
(out / "gallery/preview/j1.jpg").write_bytes(jpeg(640, 480))
mock = subprocess.Popen([sys.executable, str(HERE / "mock_immich.py"), str(PORT), "v3", str(sf), str(LOGF)])
node = subprocess.Popen(["node", "-e", f"require({json.dumps(str(APP / 'server.js'))}).startServer({{root:{json.dumps(str(out))},port:{GP},settingsDir:{json.dumps(str(T / 's34set'))}}})"])
time.sleep(1.2)
try:
    call(GP, "start", {"server": S, "key": "testkey", "options": dict(ALL, full=False)}); s = wait(GP, answer_confirm=True)
    txt = "\n".join(s["summary"]); print(txt)
    check("1 too low-resolution" in txt and "Too low-resolution\" means" in txt and "Immich itself serves 1 of these at a low resolution" in txt, "small Immich preview: explained and remembered")
    call(GP, "start", {"server": S, "key": "testkey", "options": dict(ALL, full=False), "dryRun": True}); s = wait(GP)
    txt = "\n".join(s["summary"]); print(txt)
    check("0 too low-resolution" in txt, "small Immich preview: not flagged again")
finally:
    node.terminate(); mock.terminate()
print("\n", "ALL PASSED" if not fails else f"{len(fails)} FAILED: {fails}")
sys.exit(1 if fails else 0)
