#!/usr/bin/env python3
"""Tests for pistomp-screens-api.py and the built-in screen packs.

    python3 scripts/test_pistomp_screens_api.py

Stdlib only; runs the API on a free port against temp directories.
"""
from __future__ import annotations

import copy
import glob
import http.client
import importlib.util
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BUILTIN_SRC = os.path.join(ROOT, "src", "screens", "builtin")


def load_api(data_dir: str, builtin_dir: str):
    os.environ["PISTOMP_SCREENS_DIR"] = data_dir
    os.environ["PISTOMP_SCREENS_BUILTIN"] = builtin_dir
    spec = importlib.util.spec_from_file_location("screens_api", os.path.join(HERE, "pistomp-screens-api.py"))
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def minimal_pack(pid: str = "my-pack") -> dict:
    return {
        "format": "pistomp-screen",
        "version": 1,
        "id": pid,
        "name": "My pack",
        "background": "#000",
        "layers": [
            {"id": "t", "kind": "text", "x": 10, "y": 10, "text": "{pedalboard}", "size": 16, "color": "#fff"},
            {
                "id": "r",
                "kind": "ring",
                "x": 160,
                "y": 120,
                "r": 50,
                "width": 4,
                "color": "#ffaa28",
                "segments": 12,
                "animate": [{"type": "spin", "speed": 30}],
                "bind": [{"source": "in", "target": "speed", "amount": 2}],
            },
        ],
    }


class ScreensApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="screens-test-")
        cls.data = os.path.join(cls.tmp, "data")
        cls.builtin = os.path.join(cls.tmp, "builtin")
        os.makedirs(cls.builtin)
        for f in glob.glob(os.path.join(BUILTIN_SRC, "*.pspack.json")):
            shutil.copy(f, cls.builtin)
        cls.api = load_api(cls.data, cls.builtin)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), cls.api.Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def req(self, method: str, path: str, body=None, ctype="application/json", headers=None):
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
        r = urllib.request.Request(self.base + path, data=data, method=method)
        if data is not None and ctype:
            r.add_header("Content-Type", ctype)
        for k, v in (headers or {}).items():
            r.add_header(k, v)
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    # ── built-ins ──
    def test_builtin_packs_are_valid(self):
        files = glob.glob(os.path.join(BUILTIN_SRC, "*.pspack.json"))
        self.assertGreaterEqual(len(files), 2)
        for f in files:
            with open(f, encoding="utf-8") as fh:
                text = fh.read()
            pack = json.loads(text)
            self.assertEqual(self.api.validate_pack(pack, len(text)), [], f)
            self.assertEqual(os.path.basename(f), f"{pack['id']}.pspack.json")

    def test_list_includes_builtins(self):
        code, body = self.req("GET", "/packs")
        self.assertEqual(code, 200)
        ids = {p["id"]: p for p in body["packs"]}
        self.assertTrue(ids["chrono-core"]["builtin"])

    def test_builtin_is_read_only(self):
        pack = json.load(open(os.path.join(BUILTIN_SRC, "chrono-core.pspack.json")))
        code, body = self.req("POST", "/packs/chrono-core", pack)
        self.assertEqual(code, 409)
        code, _ = self.req("POST", "/packs/chrono-core/delete", {})
        self.assertEqual(code, 409)

    # ── save / load ──
    def test_save_get_list_delete(self):
        code, body = self.req("POST", "/packs/roundtrip", minimal_pack("roundtrip"))
        self.assertEqual((code, body.get("ok")), (200, True))
        code, got = self.req("GET", "/packs/roundtrip")
        self.assertEqual(code, 200)
        self.assertEqual(got, minimal_pack("roundtrip"))
        code, body = self.req("GET", "/packs")
        self.assertIn("roundtrip", [p["id"] for p in body["packs"]])
        code, _ = self.req("POST", "/packs/roundtrip/delete", {})
        self.assertEqual(code, 200)
        code, _ = self.req("GET", "/packs/roundtrip")
        self.assertEqual(code, 404)

    def test_rejects_invalid_pack(self):
        bad = minimal_pack("bad")
        bad["layers"][1]["color"] = "orange"
        bad["layers"][0]["kind"] = "script"
        bad["motion"] = "wobbly"
        code, body = self.req("POST", "/packs/bad", bad)
        self.assertEqual(code, 422)
        joined = " ".join(body["errors"])
        self.assertIn("unknown kind", joined)
        self.assertIn("colour", joined)
        self.assertIn("motion", joined)

    def test_rejects_id_mismatch(self):
        code, body = self.req("POST", "/packs/other", minimal_pack("mine"))
        self.assertEqual(code, 422)

    def test_rejects_bad_ids_and_traversal(self):
        for pid in ("..%2Fetc", "UPPER", "a" * 41):
            code, _ = self.req("POST", f"/packs/{pid}", minimal_pack())
            self.assertEqual(code, 400, pid)
            code, _ = self.req("GET", f"/packs/{pid}")
            self.assertEqual(code, 400, pid)

    def test_rejects_non_image_asset(self):
        p = minimal_pack("assets")
        p["assets"] = {"evil": "data:text/html;base64,PHNjcmlwdD4="}
        code, body = self.req("POST", "/packs/assets", p)
        self.assertEqual(code, 422)
        p["assets"] = {"logo": "data:image/png;base64,iVBORw0KGgo="}
        p["layers"].append({"id": "img", "kind": "image", "x": 0, "y": 0, "w": 10, "h": 10, "asset": "logo"})
        code, body = self.req("POST", "/packs/assets", p)
        self.assertEqual(code, 200, body)

    def test_rejects_oversize(self):
        # Declare an oversize body; the API must refuse before reading it.
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=5)
        conn.putrequest("POST", "/packs/huge")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Content-Length", str(self.api.MAX_BODY + 10))
        conn.endheaders()
        resp = conn.getresponse()
        self.assertEqual(resp.status, 413)
        conn.close()

    # ── same-origin guard ──
    def test_requires_json_content_type(self):
        code, _ = self.req("POST", "/packs/x1", minimal_pack("x1"), ctype="text/plain")
        self.assertEqual(code, 415)

    def test_refuses_cross_origin(self):
        code, _ = self.req("POST", "/packs/x2", minimal_pack("x2"), headers={"Origin": "http://evil.example"})
        self.assertEqual(code, 403)
        code, _ = self.req(
            "POST",
            "/packs/x3",
            minimal_pack("x3"),
            headers={"Origin": "http://pistomp.local:8080", "Host": "pistomp.local"},
        )
        self.assertEqual(code, 200)

    def test_options_not_allowed(self):
        r = urllib.request.Request(self.base + "/packs", method="OPTIONS")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(r, timeout=5)
        self.assertEqual(cm.exception.code, 405)
        self.assertIsNone(cm.exception.headers.get("Access-Control-Allow-Origin"))

    # ── assignments ──
    def test_assignments(self):
        board = "/home/pistomp/data/.pedalboards/Grungy.pedalboard"
        self.req("POST", "/packs/assign-me", minimal_pack("assign-me"))
        code, body = self.req("POST", "/assignments", {"pedalboard": board, "packId": "assign-me"})
        self.assertEqual(code, 200)
        code, body = self.req("POST", "/assignments", {"pedalboard": None, "packId": "chrono-core"})
        self.assertEqual(code, 200)
        code, a = self.req("GET", "/assignments")
        self.assertEqual(a, {"default": "chrono-core", "pedalboards": {board: "assign-me"}})
        code, _ = self.req("POST", "/assignments", {"pedalboard": board, "packId": "nope"})
        self.assertEqual(code, 422)
        # Deleting a pack clears its assignments.
        self.req("POST", "/packs/assign-me/delete", {})
        code, a = self.req("GET", "/assignments")
        self.assertEqual(a["pedalboards"], {})
        self.assertEqual(a["default"], "chrono-core")


if __name__ == "__main__":
    unittest.main(verbosity=2)
