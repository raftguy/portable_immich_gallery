"""Tests the in-app refresh (app/refresh.js through app/server.js) against the mock Immich.
Needs node on PATH. Reuses the fixtures from run_tests.py."""
import json, subprocess, sys, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
src = (HERE / "run_tests.py").read_text()
exec(src[:src.index("\nfor mode in")])          # fixtures + helpers (make_state, make_gallery, tree_hash, check...)
APP = HERE.parent / "app"
fails = []


def call(port, sub, body=None, headers=None):
    h = {"Content-Type": "application/json", "X-Gallery": "1"}
    h.update(headers or {})
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/refresh/{sub}",
                                 data=json.dumps(body).encode() if body is not None else None, headers=h,
                                 method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def wait(port, answer_confirm=None):
    for _ in range(600):
        c, s = call(port, "status")
        if s["state"] == "confirm" and answer_confirm is not None:
            call(port, "confirm", {"go": answer_confirm})
        if s["state"] in ("done", "error"):
            return s
        time.sleep(0.1)
    raise RuntimeError("timeout")


INFO = {"info": True, "people": True, "pictures": True, "albums": True, "tags": True}
for mode in ("v4", "v1"):
    print(f"\n######## app, mode {mode}")
    PORT = 18100 + (mode == "v1")
    st = make_state()
    sf = T / f"astate_{mode}.json"
    sf.write_text(json.dumps(st))
    LOGF = T / f"alog_{mode}.txt"
    LOGF.unlink(missing_ok=True)
    mock = subprocess.Popen([sys.executable, str(HERE / "mock_immich.py"), str(PORT), mode, str(sf), str(LOGF)])
    root = T / f"ga_{mode}"
    out, tools = make_gallery(root, st)
    (out / "START HERE.html").write_text("<html>gallery</html>")
    settings = T / f"settings_{mode}"
    gport = 18200 + (mode == "v1")
    node = subprocess.Popen(["node", "-e", f"require({json.dumps(str(APP / 'server.js'))}).startServer("
                             f"{{root:{json.dumps(str(out))},port:{gport},settingsDir:{json.dumps(str(settings))}}})"])
    time.sleep(1.2)
    try:
        S = f"http://127.0.0.1:{PORT}"
        c, a = call(gport, "available")
        check(c == 200 and a["items"] == 5, "available: finds manifest next to START HERE.html")
        with urllib.request.urlopen(f"http://127.0.0.1:{gport}/refresh") as r:
            check(b"Refresh from Immich" in r.read(), "/refresh page served")
        c, _ = call(gport, "start", {"server": S, "key": "testkey", "options": INFO}, headers={"X-Gallery": "0"})
        check(c == 403, "POST without X-Gallery header refused")
        c, _ = call(gport, "start", {"server": S, "key": "testkey", "options": INFO}, headers={"Origin": "http://evil.example"})
        check(c == 403, "POST from another origin refused")
        c, t = call(gport, "test", {"server": S, "key": "wrong"})
        check(t["ok"] is False, f"bad key reported: {t.get('error')}")
        c, t = call(gport, "test", {"server": S, "key": "testkey"})
        check(t["ok"] is True, "test connection ok")

        # preview
        before = tree_hash(root)
        call(gport, "start", {"server": S, "key": "testkey", "options": dict(INFO, new=True, missing=True, thumbs=True), "dryRun": True})
        s = wait(gport)
        check(s["state"] == "done", f"preview finished {s.get('error')}")
        check(tree_hash(root) == before, "preview wrote nothing")

        # info only, remember key
        lib = tree_hash(out / "library")
        call(gport, "start", {"server": S, "key": "testkey", "remember": True, "options": INFO})
        s = wait(gport)
        check(s["state"] == "done", f"info refresh finished {s.get('error')} {s.get('warnings')}")
        L = LOGF.read_text().splitlines()
        check(not any("/original" in l for l in L), "info refresh downloaded no originals")
        check(all(l.startswith("GET") or l.startswith("POST /api/search/metadata") for l in L), "only GET (+search) sent to Immich")
        check(tree_hash(out / "library") == lib, "library untouched")
        M = load_datajs(out)
        A = {a["id"]: a for a in M["assets"]}
        check(A["a1"]["description"] == "Birthday party", "description refreshed")
        check(sorted(p["name"] for p in A["a1"]["people"]) == ["Person A", "Person B"], "people refreshed, hidden left out")
        check(len(A["a1"]["unassignedFaces"]) == 2, "unassigned faces")
        check(any(g["name"] == "Trip 2024" for g in M["albums"]), "renamed album matched")
        check((out / "gallery/people/p1.jpg").exists(), "person picture")
        check(json.loads((out / "manifest.json").read_text())["assets"][0]["description"] == "Birthday party", "manifest.json updated")
        check(any((out / "gallery/backups").glob("manifest-*.json")), "backup written")
        check((out / "gallery/people.js").exists(), "people.js written")
        sj = json.loads((settings / "immich-refresh.json").read_text())
        check(sj.get("server") == S and sj.get("key") == "testkey", "settings remembered on this computer (plain node has no safeStorage)")
        c, a = call(gport, "available")
        check(a["hasSavedKey"] is True, "saved key reported")

        # media: decline at confirmation
        n0 = sum("/original" in l for l in LOGF.read_text().splitlines())
        call(gport, "start", {"server": S, "key": "", "options": {"new": True, "missing": True}})
        s = wait(gport, answer_confirm=False)
        check(s["state"] == "done" and sum("/original" in l for l in LOGF.read_text().splitlines()) == n0, "declining downloads downloads nothing (saved key used)")

        # media: accept
        lib = tree_hash(out / "library")
        call(gport, "start", {"server": S, "key": "", "options": {"new": True, "missing": True, "albums": True}})
        s = wait(gport, answer_confirm=True)
        check(s["state"] == "done", f"media finished {s.get('error')}")
        after = tree_hash(out / "library")
        check(all(after.get(k) == v for k, v in lib.items()), "existing originals untouched")
        M = load_datajs(out)
        A = {a["id"]: a for a in M["assets"]}
        check(A.get("n1", {}).get("path") == "library/Family/n1.jpg" and (out / "library/Family/n1.jpg").read_text() == "NEW-1-content", "new item downloaded, existing naming")
        check(A.get("n3", {}).get("path") == "library/Family/a3 (2).jpg", "name collision -> new name")
        check("n2" not in A, "duplicate skipped")
        check((out / "library/Family/a2.jpg").read_text() == "BBBB-original-2", "missing original restored")
        check(A.get("n1", {}).get("thumbnail"), "thumbnail for new item")
        check(not list(out.rglob("*.part")), "no .part files")
        n1 = sum("/original" in l for l in LOGF.read_text().splitlines())
        call(gport, "start", {"server": S, "key": "", "options": {"new": True, "missing": True}})
        s = wait(gport, answer_confirm=True)
        check(sum("/original" in l for l in LOGF.read_text().splitlines()) == n1, "second run downloads nothing")
        check(len(load_datajs(out)["assets"]) == len(M["assets"]), "second run adds nothing")

        # verify
        (out / "library/Family/a1.jpg").write_text("corrupt")
        call(gport, "start", {"server": S, "key": "", "options": {"verify": True}})
        s = wait(gport)
        check(any("a1.jpg" in w for w in s["warnings"]) and (out / "library/Family/a1.jpg").read_text() == "corrupt", "verify reports, changes nothing")

        # data.js only (no manifest.json), as on an end user's drive
        (out / "manifest.json").unlink()
        c, a = call(gport, "available")
        check(a["items"] > 0 and a["from"] == "gallery/data.js", "works from data.js alone")
        call(gport, "start", {"server": S, "key": "", "options": INFO})
        s = wait(gport)
        check(s["state"] == "done" and not (out / "manifest.json").exists(), "data.js-only refresh ok, no manifest created")
    finally:
        node.terminate()
        mock.terminate()

# ---- preview counts and changed thumbnails (thumbhash) ----------------------------------------
print("\n######## preview counts / changed thumbnails")
fails2 = []
PORT, gport = 18110, 18210
st = make_state()
for aid in st["assets"]:
    st["assets"][aid]["thumbhash"] = "h-" + aid
sf = T / "tstate.json"; sf.write_text(json.dumps(st)); LOGF = T / "tlog.txt"
root = T / "gt"; out, tools = make_gallery(root, st); (out / "START HERE.html").write_text("x")
(out / "gallery/thumbs/a3.webp").unlink()                                          # one missing thumbnail
mf = json.loads((out / "manifest.json").read_text())
for a in mf["assets"]:
    if a["id"] == "a4": a["path"] = "library/Trip/a4.tif"; a["file"] = "a4.tif"
(out / "manifest.json").write_text(json.dumps(mf)); (out / "library/Trip/a4.mov").rename(out / "library/Trip/a4.tif")
(out / "gallery/thumbs/a4.webp").write_bytes(b"II*\x00not-an-image")                  # broken: TIFF bytes saved as a thumbnail
st["no_thumb"] = ["a2"]; sf.write_text(json.dumps(st))
def servers():
    m = subprocess.Popen([sys.executable, str(HERE / "mock_immich.py"), str(PORT), "v4", str(sf), str(LOGF)])
    n = subprocess.Popen(["node", "-e", f"require({json.dumps(str(APP / 'server.js'))}).startServer({{root:{json.dumps(str(out))},port:{gport},settingsDir:{json.dumps(str(T / 'tset'))}}})"])
    time.sleep(1.2); return m, n
S = f"http://127.0.0.1:{PORT}"
m, n = servers()
try:
    call(gport, "start", {"server": S, "key": "testkey", "options": INFO, "dryRun": True}); s = wait(gport)
    txt = "\n".join(s["summary"]); print(txt)
    check("People pictures: 2 would be fetched (2 missing, 0 changed in Immich)" in txt, "preview counts people pictures")
    check("Thumbnails and previews: 0 would be fetched (8 missing, 1 broken or not viewable" in txt and "2 TIF" in txt and "Tick" in txt, "preview counts missing + broken thumbnails, by type")
    call(gport, "start", {"server": S, "key": "testkey", "options": INFO}); wait(gport)          # baseline thumbhash saved
    check(json.loads((out / "manifest.json").read_text())["assets"][0].get("thumbhash") == "h-a1", "thumbhash baseline stored")
finally:
    m.terminate(); n.terminate()
st["assets"]["a1"]["thumbhash"] = "edited"; st["people"]["p1"]["updatedAt"] = "u1-new"; sf.write_text(json.dumps(st))
m, n = servers()
try:
    lib = tree_hash(out / "library")
    call(gport, "start", {"server": S, "key": "testkey", "options": dict(INFO, thumbs=True), "dryRun": True}); s = wait(gport)
    txt = "\n".join(s["summary"]); print(txt)
    check("People pictures: 1 would be fetched (0 missing, 1 changed in Immich), 1 already up to date" in txt, "preview: changed person picture")
    check("1 changed in Immich" in txt, "preview: changed thumbnail counted")
    check((out / "gallery/thumbs/a1.webp").read_bytes() == b"RIFF0000WEBPt", "preview did not replace thumbnail")
    call(gport, "start", {"server": S, "key": "testkey", "options": dict(INFO, thumbs=True)}); s = wait(gport)
    print("\n".join(s["summary"]))
    check(b"THUMB-thumbnail-a1" in (out / "gallery/thumbs/a1.webp").read_bytes(), "changed thumbnail re-fetched (old one replaced)")
    check(b"THUMB-thumbnail-a4" in (out / "gallery/thumbs/a4.webp").read_bytes() and (out / "gallery/preview/a4.jpg").exists(), "broken TIF thumbnail replaced, preview fetched")
    check(any("no usable thumbnail or preview for 1 item(s): 1 JPG" in x for x in s["summary"]), "asset with no Immich thumbnail reported")
    M = load_datajs(out); A = {a["id"]: a for a in M["assets"]}
    check(A["a4"]["thumbnail"] == "gallery/thumbs/a4.webp" and "thumbnail" not in A["a2"], "data.js points at valid thumbnails only")
    check((out / "gallery/thumbs/a3.webp").exists(), "missing thumbnail fetched")
    check(tree_hash(out / "library") == lib, "originals untouched")
    call(gport, "start", {"server": S, "key": "testkey", "options": dict(INFO, thumbs=True), "dryRun": True}); s = wait(gport)
    txt = "\n".join(s["summary"])
    check("People pictures: 0 would be fetched" in txt and "Thumbnails and previews: 2 would be fetched (2 missing, 0 broken or not viewable, 0 too low-resolution, 0 changed" in txt, f"after refresh, only the item Immich has no thumbnail for is left: {txt}")
finally:
    m.terminate(); n.terminate()
print("\n", "ALL PASSED" if not fails else f"{len(fails)} FAILED: {fails}")
sys.exit(1 if fails else 0)
