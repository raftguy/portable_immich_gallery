import hashlib, json, os, shutil, subprocess, sys, time, socket
from pathlib import Path

T = Path(__file__).resolve().parent / "_run"; T.mkdir(exist_ok=True)
SCRIPT = str(Path(__file__).resolve().parents[2] / "Gallery Files" / "tools" / "immich" / "immich_refresh.py")
fails = []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        fails.append(msg)


def tree_hash(d):
    out = {}
    for p in sorted(Path(d).rglob("*")):
        if p.is_file():
            out[str(p.relative_to(d))] = (hashlib.sha256(p.read_bytes()).hexdigest(), p.stat().st_mtime_ns)
    return out


def face(x, pid=None):
    f = {"id": "f" + str(x), "boundingBoxX1": x, "boundingBoxY1": 10, "boundingBoxX2": x + 50, "boundingBoxY2": 80,
         "imageWidth": 1000, "imageHeight": 800, "sourceType": "machine-learning"}
    if pid:
        f["personId"] = pid
    return f


def exif(desc="", city=None):
    return {"description": desc, "make": "CameraMaker", "model": "Model 1", "city": city, "country": "Sample Country",
            "dateTimeOriginal": "2023-07-04T12:00:00.000Z"}


def make_state():
    C = {"a1": "AAAA-original-1", "a2": "BBBB-original-2", "a3": "CCCC-original-3", "a4": "DDDD-original-4",
         "n1": "NEW-1-content", "n2": "AAAA-original-1", "n3": "NEW-3-other-bytes", "x1": "HOLIDAY-1", "z9": "not-in-parent"}
    A = {}
    for aid, fn, desc, dt in [("a1", "a1.jpg", "Birthday party", "2023-07-04T12:00:00.000Z"),
                              ("a2", "a2.jpg", "", "2023-07-05T12:00:00.000Z"),
                              ("a3", "a3.jpg", "Beach", "2023-08-01T09:00:00.000Z"),
                              ("a4", "a4.mov", "Road trip", "2024-01-02T12:00:00.000Z"),
                              ("n1", "n1.jpg", "new one", "2024-05-01T12:00:00.000Z"),
                              ("n2", "copy_of_a1.jpg", "", "2024-05-01T12:00:00.000Z"),
                              ("n3", "a3.jpg", "same name diff bytes", "2024-05-02T12:00:00.000Z"),
                              ("x1", "holiday.jpg", "Holiday", "2024-12-25T12:00:00.000Z"),
                              ("z9", "z9.jpg", "", "2024-12-25T12:00:00.000Z")]:
        A[aid] = {"id": aid, "originalFileName": fn, "type": "VIDEO" if fn.endswith(".mov") else "IMAGE",
                  "localDateTime": dt, "fileCreatedAt": dt, "isFavorite": aid == "a3", "isTrashed": False,
                  "duration": "0:00:05.000000" if fn.endswith(".mov") else "0:00:00.00000",
                  "exifInfo": exif(desc, "Sample City"), "tags": [{"id": "t1", "name": "Summer", "value": "Events/Summer"}] if aid == "a1" else [],
                  "owner": {"email": "x"}, "originalPath": "/srv/x"}
    P = {"p1": {"id": "p1", "name": "Person A", "isHidden": False, "birthDate": None, "updatedAt": "u1"},
         "p2": {"id": "p2", "name": "Person B", "isHidden": False, "birthDate": "1990-01-01", "updatedAt": "u2"},
         "p3": {"id": "p3", "name": "Hidden Person", "isHidden": True, "updatedAt": "u3"},
         "p4": {"id": "p4", "name": "", "isHidden": False, "updatedAt": "u4"}}
    F = {"a1": [face(10, "p1"), face(200, "p2"), face(400, "p3"), face(600, "p4"), face(800)],
         "a3": [face(10, "p2")], "n1": [face(10, "p1")]}
    AL = {"al1": {"albumName": "Family", "description": "fam desc", "assets": ["a1", "a2", "a3", "n1", "n2", "n3", "z9"]},
          "al2": {"albumName": "Trip 2024", "description": "new trip desc", "assets": ["a4"]},
          "al3": {"albumName": "Holiday", "assets": ["x1"]},
          "alp": {"albumName": "Name", "assets": ["a1", "a2", "a3", "a4", "n1", "n2", "n3", "x1"]}}
    return {"assets": A, "content": C, "people": P, "faces": F, "albums": AL}


def make_gallery(root, st):
    if root.exists():
        shutil.rmtree(root)
    out, tools = root / "USB" / "Gallery", root / "tools"
    (out / "gallery" / "thumbs").mkdir(parents=True)
    (out / "gallery" / "preview").mkdir(parents=True)
    tools.mkdir(parents=True)
    for aid, rel in [("a1", "library/Family/a1.jpg"), ("a3", "library/Family/a3.jpg"), ("a4", "library/Trip/a4.mov")]:
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        (out / rel).write_text(st["content"][aid])
        (out / "gallery" / "thumbs" / f"{aid}.webp").write_bytes(b"RIFF0000WEBPt")
    mf = {"assets": [
        {"id": "a1", "file": "a1.jpg", "path": "library/Family/a1.jpg", "type": "IMAGE", "takenAt": "2023-07-04T12:00:00Z",
         "description": "old text", "people": [{"name": "Person A"}], "albums": "Family", "stack": None, "downloaded": True},
        {"id": "a2", "file": "a2.jpg", "path": "library/Family/a2.jpg", "type": "IMAGE", "takenAt": "2023-07-05T12:00:00Z", "albums": "Family"},
        {"id": "a3", "file": "a3.jpg", "path": "library/Family/a3.jpg", "type": "IMAGE", "takenAt": "2023-08-01T09:00:00Z", "albums": "Family"},
        {"id": "a4", "file": "a4.mov", "path": "library/Trip/a4.mov", "type": "VIDEO", "takenAt": "2024-01-02T12:00:00Z", "albums": "Trip", "playback": "library/Trip/a4.mp4"},
        {"id": "gone1", "file": "gone.jpg", "path": "library/Family/gone.jpg", "type": "IMAGE", "takenAt": "2020-01-01"}],
        "albums": [{"name": "Family", "assets": ["a1", "a2", "a3"]}, {"name": "Trip", "assets": ["a4"]}],
        "people": [{"name": "Person A", "assets": ["a1"]}, {"name": "Former Person", "assets": ["a3"]}],
        "stacks": []}
    (out / "manifest.json").write_text(json.dumps(mf))
    (out / "gallery" / "data.js").write_text("window.MANIFEST = {};")
    (tools / "config.json").write_text(json.dumps({"server": f"http://127.0.0.1:{PORT}", "api_key": "testkey",
                                                   "parent_album": "Name", "albums_csv": "albums.csv",
                                                   "output_dir": str(out), "work_dir": "_work", "workers": 4}))
    (tools / "albums.csv").write_text("﻿include,album,modified,items\nx,Family,,\nx,Trip,,\nx,Holiday,,\n,Other,,\n", encoding="utf-8")
    return out, tools


def run(tools, *a, inp=None):
    r = subprocess.run([sys.executable, SCRIPT, "--config", str(tools / "config.json"), *a],
                       capture_output=True, text=True, input=inp, timeout=120)
    print(r.stdout[-2500:], r.stderr[-2000:])
    return r


def load_datajs(out):
    s = (out / "gallery" / "data.js").read_text()
    return json.loads(s.split("window.MANIFEST = ", 1)[1].rstrip().rstrip(";"))


def logged():
    return LOGF.read_text().splitlines() if LOGF.exists() else []


for mode in ("v4", "v1"):
    print(f"\n######## mode {mode}")
    PORT = 18000 + (1 if mode == "v1" else 0)
    st = make_state()
    sf = T / f"state_{mode}.json"
    sf.write_text(json.dumps(st))
    LOGF = T / f"log_{mode}.txt"
    LOGF.unlink(missing_ok=True)
    srv = subprocess.Popen([sys.executable, str(Path(__file__).resolve().parent / "mock_immich.py"), str(PORT), mode, str(sf), str(LOGF)])
    time.sleep(0.8)
    try:
        root = T / f"g_{mode}"
        out, tools = make_gallery(root, st)
        lib_before = tree_hash(out / "library")

        # --- dry run writes nothing
        before = tree_hash(root)
        r = run(tools, "--yes", "--dry-run", "--with", "new,missing,thumbs")
        check(r.returncode == 0, "dry run exits 0")
        after = tree_hash(root)
        check(before == after, "dry run changed no files")
        check(not any("/original" in l for l in logged()), "dry run downloaded no originals")

        # --- info-only refresh (defaults)
        r = run(tools, "--yes")
        check(r.returncode == 0, "info refresh exits 0")
        L = logged()
        check(not any("/original" in l for l in L), "info refresh: no original downloads")
        check(all(l.startswith("GET") or l.startswith("POST /api/search/metadata") for l in L), "only GET (+search POST) sent")
        check(tree_hash(out / "library") == lib_before, "info refresh: library untouched")
        M = load_datajs(out)
        A = {a["id"]: a for a in M["assets"]}
        check(A["a1"]["description"] == "Birthday party", "description refreshed")
        check(A["a1"]["exifInfo"]["city"] == "Sample City", "exif refreshed")
        names = sorted(p["name"] for p in A["a1"]["people"])
        check(names == ["Person A", "Person B"], f"people on a1 = {names} (hidden excluded)")
        check(len(A["a1"]["people"][0]["faces"]) == 1 and "boundingBoxX1" in A["a1"]["people"][0]["faces"][0], "faces have boxes")
        check(len(A["a1"]["unassignedFaces"]) == 2, "unnamed + unassigned faces kept as unassigned")
        check(A["a1"]["tags"] == [{"name": "Summer", "value": "Events/Summer"}], "tags refreshed")
        check(A["a3"]["isFavorite"] is True, "favorite refreshed")
        check(A["a4"].get("playback") == "library/Trip/a4.mp4" and A["a4"]["path"] == "library/Trip/a4.mov", "path/playback untouched")
        check("gone1" in A, "item missing from Immich kept")
        check(len(M["assets"]) == 5, "no assets added in info mode")
        alb = {g["name"]: g for g in M["albums"]}
        check("Trip 2024" in alb and alb["Trip 2024"]["description"] == "new trip desc", "album renamed + description")
        check(alb["Family"]["assets"] == ["a1", "a2", "a3"], f"album membership limited to gallery items: {alb['Family']['assets']}")
        check("Holiday" not in alb, "new album with no gallery items not added in info mode")
        check(A["a1"]["albums"] == "Family", "text albums field rebuilt")
        P = {p["name"]: p for p in M["people"]}
        check(set(P) == {"Person A", "Person B"}, f"people index {sorted(P)}")
        check(P["Person A"].get("thumbnail") == "gallery/people/p1.jpg" and (out / "gallery/people/p1.jpg").exists(), "person picture written")
        check(P["Person B"]["birthDate"] == "1990-01-01", "birthDate copied")
        check((out / "gallery" / "people.js").exists(), "people.js written")
        check(any((tools / "_work" / "backups").glob("manifest-*.json")), "backup made")
        check("owner" not in A["a1"] and "originalPath" not in A["a1"], "server-only fields not copied")

        # --- media refresh
        lib_before = tree_hash(out / "library")
        n_orig = sum("/original" in l for l in logged())
        r = run(tools, "--yes", "--with", "new,missing,thumbs")
        check(r.returncode == 0, "media refresh exits 0")
        lib_after = tree_hash(out / "library")
        for k, v in lib_before.items():
            check(lib_after.get(k) == v, f"existing original untouched: {k}")
        M = load_datajs(out)
        A = {a["id"]: a for a in M["assets"]}
        check("n1" in A and (out / A["n1"]["path"]).read_text() == "NEW-1-content", f"new item downloaded at {A.get('n1', {}).get('path')}")
        check(A["n1"]["path"] == "library/Family/n1.jpg", "new item follows existing naming")
        check("n2" not in A, "duplicate (same checksum) skipped")
        check("n3" in A and A["n3"]["path"] == "library/Family/a3 (2).jpg", f"name collision gets new name: {A.get('n3', {}).get('path')}")
        check((out / "library/Family/a3.jpg").read_text() == "CCCC-original-3", "colliding original not overwritten")
        check((out / "library/Family/a2.jpg").read_text() == "BBBB-original-2", "missing original re-downloaded")
        check("z9" not in A, "item outside parent album skipped")
        check("x1" in A and any(g["name"] == "Holiday" for g in M["albums"]), "newly ticked album added with its item")
        check(A["n1"].get("thumbnail") and (out / A["n1"]["thumbnail"]).exists(), "thumbnail fetched for new item")
        check(A["a1"]["thumbnail"] == "gallery/thumbs/a1.webp", "existing thumbnail kept")
        check(not list(out.rglob("*.part")), "no .part files left")
        fam = next(g for g in M["albums"] if g["name"] == "Family")
        check(set(fam["assets"]) == {"a1", "a2", "a3", "n1", "n3"}, f"Family album members {fam['assets']}")
        check(any(p["name"] == "Person A" and "n1" in p["assets"] for p in M["people"]), "new item in people index")
        n_orig2 = sum("/original" in l for l in logged())

        # --- second media run: nothing to download
        snap = tree_hash(out / "library")
        r = run(tools, "--yes", "--with", "new,missing,thumbs")
        check(sum("/original" in l for l in logged()) == n_orig2, "re-run downloads nothing")
        check(tree_hash(out / "library") == snap, "re-run leaves library untouched")
        M2 = load_datajs(out)
        check(len(M2["assets"]) == len(M["assets"]), "re-run adds no duplicates")

        # --- verify option, with a corrupted file
        (out / "library/Family/a1.jpg").write_text("corrupted!")
        snap = tree_hash(out / "library")
        r = run(tools, "--yes", "--with", "verify")
        check("library/Family/a1.jpg" in r.stdout and "differs" in r.stdout, "verify reports corrupted file")
        check(tree_hash(out / "library") == snap, "verify changes no files")

        # --- console picker
        r = run(tools, "--no-gui", inp="1 6\np\n\n")
        check("Refreshing: people, pictures, albums, tags, new" in r.stdout and "PREVIEW" in r.stdout, "console picker toggles work")
    finally:
        srv.terminate()

print("\n", "ALL PASSED" if not fails else f"{len(fails)} FAILED: {fails}")
