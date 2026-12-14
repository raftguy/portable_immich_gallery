"""Mock Immich server. usage: mock_immich.py <port> <mode v1|v4> <state.json> <log>"""
import base64, hashlib, json, sys, re, urllib.parse
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

port, mode, state_f, log_f = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
ST = json.load(open(state_f))
KEY = "testkey"
LOG = open(log_f, "a", buffering=1)


def content(aid):
    return ST["content"][aid].encode("latin1")


def jpeg(w, h, tag=b""):
    import struct
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, h, w, 3) + b"\x01\x22\x00\x02\x11\x01\x03\x11\x01"
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + sof + tag + b"\xff\xd9"


def webp(w, h, tag=b""):
    import struct
    body = b"VP8X" + struct.pack("<I", 10) + b"\x00\x00\x00\x00" + (w - 1).to_bytes(3, "little") + (h - 1).to_bytes(3, "little") + tag
    return b"RIFF" + struct.pack("<I", len(body) + 4) + b"WEBP" + body


WEB_MIME = ("image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp")


def asset_dto(aid):
    a = dict(ST["assets"][aid])
    c = content(aid)
    a["checksum"] = base64.b64encode(hashlib.sha1(c).digest()).decode()
    a["exifInfo"]["fileSizeInByte"] = len(c)
    ppl = {}
    unassigned = []
    for f in ST["faces"].get(aid, []):
        pid = f.get("personId")
        face = {k: v for k, v in f.items() if k != "personId"}
        if pid:
            p = dict(ST["people"][pid])
            ppl.setdefault(pid, dict(p, faces=[]))["faces"].append(face)
        else:
            unassigned.append(face)
    if mode == "v1":
        a["people"] = list(ppl.values())
        a["unassignedFaces"] = unassigned
    else:
        a["people"] = [{k: v for k, v in p.items() if k != "faces"} for p in ppl.values()]
    return a


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body=b"", ctype="application/json", extra=None):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def handle_any(self, method):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        LOG.write(f"{method} {u.path} {u.query}\n")
        if self.headers.get("x-api-key") != KEY:
            return self.send(401, {"message": "bad key"})
        p = u.path
        if not p.startswith("/api/"):
            return self.send(404, {})
        p = p[4:]
        if method == "POST" and p == "/search/metadata":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            ids = []
            for al in body.get("albumIds", []):
                ids += ST["albums"][al]["assets"]
            page, size = int(body.get("page", 1)), int(body.get("size", 250))
            chunk = ids[(page - 1) * size: page * size]
            nxt = str(page + 1) if page * size < len(ids) else None
            return self.send(200, {"assets": {"items": [{"id": i} for i in chunk], "count": len(chunk), "nextPage": nxt}})
        if method != "GET":
            return self.send(405, {"message": "mock is read-only"})
        if p == "/server/version":
            return self.send(200, {"major": 1 if mode == "v1" else 2, "minor": 3, "patch": 0})
        m = re.fullmatch(r"/assets/([\w-]+)", p)
        if m:
            aid = m.group(1)
            return self.send(200, asset_dto(aid)) if aid in ST["assets"] else self.send(404, {"message": "not found"})
        m = re.fullmatch(r"/assets/([\w-]+)/original", p)
        if m:
            c = content(m.group(1))
            rng = self.headers.get("Range")
            if rng:
                start = int(rng.split("=")[1].split("-")[0])
                return self.send(206, c[start:], "application/octet-stream",
                                 {"Content-Range": f"bytes {start}-{len(c)-1}/{len(c)}"})
            return self.send(200, c, "application/octet-stream")
        m = re.fullmatch(r"/assets/([\w-]+)/thumbnail", p)
        if m:
            aid, size = m.group(1), q.get("size", "thumbnail")
            if aid in ST.get("no_thumb", []):
                return self.send(404, {"message": "Asset media not found"})
            tag = f"THUMB-{size}-{aid}".encode()
            if mode == "v3":          # Immich 3.4: real image bytes; fullsize redirects like the real server
                mime = ST["assets"].get(aid, {}).get("originalMimeType", "image/jpeg")
                if size == "fullsize":
                    if mime in WEB_MIME:
                        self.send_response(302); self.send_header("Location", f"/api/assets/{aid}/original"); self.send_header("Content-Length", "0"); self.end_headers(); return
                    if aid not in ST.get("fullsize", []):
                        self.send_response(302); self.send_header("Location", f"/api/assets/{aid}/thumbnail?size=preview"); self.send_header("Content-Length", "0"); self.end_headers(); return
                    return self.send(200, jpeg(6000, 4000, tag), "image/jpeg")
                if size == "preview":
                    ps = ST.get("preview_size", 1440)
                    return self.send(200, jpeg(ps, ps * 2 // 3, tag), "image/jpeg")
                return self.send(200, webp(375, 250, tag), "image/webp")
            return self.send(200, webp(375, 250, tag) if size == "thumbnail" else jpeg(1440, 960, tag),
                             "image/webp" if size == "thumbnail" else "image/jpeg")
        if p == "/faces":
            if mode == "v1":
                return self.send(403, {"message": "Missing permission: face.read"})
            out = []
            for f in ST["faces"].get(q["id"], []):
                face = {k: v for k, v in f.items() if k != "personId"}
                face["person"] = dict(ST["people"][f["personId"]]) if f.get("personId") else None
                out.append(face)
            return self.send(200, out)
        if p == "/people":
            ppl = list(ST["people"].values())
            return self.send(200, {"people": ppl, "total": len(ppl), "hidden": 0, "hasNextPage": False})
        m = re.fullmatch(r"/people/([\w-]+)/thumbnail", p)
        if m:
            return self.send(200, jpeg(250, 250, f"FACEPIC-{m.group(1)}".encode()), "image/jpeg")
        if p == "/albums":
            return self.send(200, [{"id": k, "albumName": v["albumName"], "description": v.get("description", ""),
                                    "assetCount": len(v["assets"])} for k, v in ST["albums"].items()
                                   if "assetId" not in q or q["assetId"] in v["assets"]])
        m = re.fullmatch(r"/albums/([\w-]+)", p)
        if m:
            v = ST["albums"][m.group(1)]
            d = {"id": m.group(1), "albumName": v["albumName"], "description": v.get("description", ""),
                 "assetCount": len(v["assets"])}
            if mode == "v1":
                d["assets"] = [{"id": i} for i in v["assets"]]
            return self.send(200, d)
        return self.send(404, {"message": "no route " + p})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
