#!/usr/bin/env python3
"""diag.py <folder> - why does every SHA1 mismatch?"""
import base64, hashlib, json, pathlib, random, sys
from collections import Counter

folder = pathlib.Path(sys.argv[1]).resolve()
mf = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
assets = [a for a in mf["assets"] if (folder / a["path"]).exists()
          and a.get("immich_sha1_b64")]

print("length distribution of immich_sha1_b64:")
for n, c in Counter(len(a["immich_sha1_b64"]) for a in assets).most_common():
    note = {28: "<- SHA1 (20 bytes)", 44: "<- SHA256 base64 (32 bytes)",
            40: "<- hex digest", 32: "<- hex digest (md5)",
            64: "<- SHA256 hex", 56: "<- base64 OF hex (double-encoded)"}.get(n, "")
    print(f"   {n} chars x {c}   {note}")

def digests(path):
    h1, h256, m5 = hashlib.sha1(), hashlib.sha256(), hashlib.md5()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h1.update(b); h256.update(b); m5.update(b)
    b64 = lambda d: base64.b64encode(d).decode()
    return {"sha1_b64": b64(h1.digest()), "sha1_hex": h1.hexdigest(),
            "sha256_b64": b64(h256.digest()), "sha256_hex": h256.hexdigest(),
            "md5_b64": b64(m5.digest()),
            "b64_of_sha1_hex": b64(h1.hexdigest().encode())}

random.seed(1)
hits = Counter()
for a in random.sample(assets, min(5, len(assets))):
    want = a["immich_sha1_b64"]
    got = digests(folder / a["path"])
    print(f"\n{a['file']}")
    print(f"   manifest:  {want}")
    for k, v in got.items():
        print(f"   {k:18} {v}   {'<== MATCH' if v == want else ''}")
        if v == want:
            hits[k] += 1

print("\nmatching scheme:", dict(hits) or "none of the standard schemes")
