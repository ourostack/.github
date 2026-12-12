#!/usr/bin/env python3
"""Tests for upscale.py's nightFromFlatDay and nightFromDay paths: python3 brand/tools/upscale_test.py

Each test copies upscale.py and relight_transfer.py into a scratch brand/ tree with a tiny synthetic scene and runs
upscale.py with --reuse (no Real-ESRGAN), so it needs only Pillow, numpy, scipy and scikit-image."""
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

TOOLS = Path(__file__).resolve().parent
W, H = 192, 72


def webp(im):
    buf = io.BytesIO()
    im.save(buf, "WEBP", lossless=True)
    return buf.getvalue()


def sha(b):
    return hashlib.sha256(b).hexdigest()


def scene_images():
    """A day with hard sun stripes, its flattened copy, and a dark night lit by one lamp."""
    y, x = np.mgrid[0:H, 0:W]
    base = np.stack([120 + 60 * np.sin(x / 9.0), 110 + 50 * np.cos(y / 7.0), 100 + 40 * np.sin((x + y) / 11.0)], -1)
    flat = base.clip(0, 255).astype(np.uint8)
    stripes = (((x - y) % 8) < 3)[..., None]  # hard window-grid sun stripes, finer than the transfer window
    day = np.where(stripes, (base * 1.7).clip(0, 255), base).astype(np.uint8)
    lamp = np.exp(-((x - 140) ** 2 + (y - 30) ** 2) / 800.0)[..., None]
    night = (base * (0.18 + 0.8 * lamp) * np.array([0.8, 0.85, 1.1])).clip(0, 255).astype(np.uint8)
    return Image.fromarray(day), Image.fromarray(flat), Image.fromarray(night)


class Scratch(unittest.TestCase):
    """A scratch brand/ tree with upscale.py, relight_transfer.py and a tiny synthetic scene x."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        brand = self.root / "brand"
        (brand / "tools").mkdir(parents=True)
        for f in ("upscale.py", "relight_transfer.py"):
            shutil.copy(TOOLS / f, brand / "tools" / f)
        day, flat, night = scene_images()
        files = {"headers/x.webp": webp(day), "headers/x-dark.webp": webp(night), "flat/x.webp": webp(flat)}
        for rel, data in files.items():
            (brand / rel).parent.mkdir(parents=True, exist_ok=True)
            (brand / rel).write_bytes(data)
        self.flat_sha = sha(files["flat/x.webp"])
        self.prov = [{"file": rel, "sha256": sha(data)} for rel, data in files.items()]
        self.crops = {"x": {"wide": 96, "phone": 96, "nightFromFlatDay": "flat/x.webp"}}
        self.reuse = self.root / "reuse"
        self.reuse.mkdir()
        flat.resize((W * 4, H * 4), Image.LANCZOS).save(self.reuse / "x-dark-flat.png")
        day.resize((W * 4, H * 4), Image.LANCZOS).save(self.reuse / "x.png")
        self.write()

    def tearDown(self):
        shutil.rmtree(self.root)

    def write(self):
        (self.root / "brand/provenance.json").write_text(json.dumps(self.prov))
        (self.root / "brand/tools/crops.json").write_text(json.dumps(self.crops))

    def run_upscale(self, *scenes):
        if "x-dark" in scenes and "x" not in scenes and not (self.root / "brand/upscaled/x.webp").exists():
            subprocess.run([sys.executable, str(self.root / "brand/tools/upscale.py"), "--reuse", str(self.reuse), "x"], capture_output=True)
        return subprocess.run([sys.executable, str(self.root / "brand/tools/upscale.py"), "--reuse", str(self.reuse), *scenes],
                              capture_output=True, text=True)


class NightFromFlatDay(Scratch):
    def test_night_master_is_the_flat_day_under_night_light(self):
        r = self.run_upscale("x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertEqual(entry["alsoFrom"], {"file": "flat/x.webp", "sha256": self.flat_sha})
        self.assertIn("nightFromFlatDay", entry["operation"])
        self.assertIn("flattened copy", entry["approval"])
        # the master is the flat day's 4x under the night's light, not the striped day's: the sun stripe stays gone
        sys.path.insert(0, str(TOOLS))
        from relight_transfer import transfer
        day, flat, night = scene_images()
        master = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)
        from_flat = np.asarray(transfer(flat.resize((W * 4, H * 4), Image.LANCZOS), night), float)
        from_day = np.asarray(transfer(day.resize((W * 4, H * 4), Image.LANCZOS), night), float)
        self.assertLess(np.abs(master - from_flat).mean(), 1.0)
        self.assertGreater(np.abs(master - from_day).mean(), 3 * np.abs(master - from_flat).mean())

    def test_night_lights_keep_the_night_headers_own_light_sources(self):
        mask = np.zeros((H, W), np.uint8)
        mask[20:40, 130:150] = 255  # the lamp
        data = webp(Image.fromarray(mask))
        (self.root / "brand/flat/x-lights.webp").write_bytes(data)
        self.prov.append({"file": "flat/x-lights.webp", "sha256": sha(data)})
        self.crops["x"]["nightLights"] = "flat/x-lights.webp"
        self.write()
        r = self.run_upscale("x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertEqual(entry["lightsFrom"]["file"], "flat/x-lights.webp")
        self.assertNotIn("mode", entry["lightsFrom"])
        night = np.asarray(scene_images()[2].resize((W * 4, H * 4), Image.LANCZOS), float)
        master = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)
        inside = master[100:140, 540:580] - night[100:140, 540:580]
        self.assertLess(np.abs(inside).mean(), 2.0)

    def add_lights(self, mode=None):
        mask = np.zeros((H, W), np.uint8)
        mask[10:62, 40:150] = 255  # a lit figure, larger than a lamp
        data = webp(Image.fromarray(mask))
        (self.root / "brand/flat/x-lights.webp").write_bytes(data)
        self.prov.append({"file": "flat/x-lights.webp", "sha256": sha(data)})
        self.crops["x"]["nightLights"] = "flat/x-lights.webp"
        if mode:
            self.crops["x"]["nightLightsMode"] = mode
        self.write()

    def edge_scene(self):
        """Day and flat day: a hard vertical edge at x = 96, bright left (200), darker right (100). Night: the same 1x
        edge, the left dimmed to 40 and the right to 90 (very different gains on the two sides)."""
        d = np.zeros((H, W, 3), np.uint8); n = np.zeros((H, W, 3), np.uint8)
        d[:, :96], d[:, 96:], n[:, :96], n[:, 96:] = 200, 100, 40, 90
        files = {"headers/x.webp": webp(Image.fromarray(d)), "headers/x-dark.webp": webp(Image.fromarray(n)),
                 "flat/x.webp": webp(Image.fromarray(d))}
        for rel, data in files.items():
            (self.root / "brand" / rel).write_bytes(data)
        self.prov = [e for e in self.prov if e["file"] not in files] + [{"file": r, "sha256": sha(b)} for r, b in files.items()]
        for name in ("x.png", "x-dark-flat.png"):
            Image.fromarray(d).resize((W * 4, H * 4), Image.NEAREST).save(self.reuse / name)

    def test_ratio_lights_keep_the_day_masters_sharp_edge(self):
        self.edge_scene()
        self.add_lights("ratio")
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertIn("nightLightsMode ratio", entry["operation"])
        self.assertEqual(entry["lightsFrom"]["mode"], "ratio")
        row = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("L"), float)[144]
        # the day master's edge at x = 384 stays a hard step (the night header's Lanczos 4x spreads it over 4 px and
        # rings)...
        self.assertGreater(np.abs(np.diff(row[370:400])).max(), 0.4 * (90 - 40))
        # ...and neither side's gain spills onto the other (no halo band beside the edge, as a Gaussian-smoothed gain has)
        self.assertLess(np.abs(row[384 - 40:384 - 8] - 40).max(), 4)
        self.assertLess(np.abs(row[384 + 8:384 + 40] - 90).max(), 4)

    def test_ratio_joint_lights_keep_the_edge_and_are_recorded(self):
        self.edge_scene()
        self.add_lights("ratio-joint")
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertIn("nightLightsMode ratio-joint", entry["operation"])
        self.assertEqual(entry["lightsFrom"]["mode"], "ratio-joint")
        row = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("L"), float)[144]
        self.assertGreater(np.abs(np.diff(row[370:400])).max(), 0.4 * (90 - 40))
        self.assertLess(np.abs(row[384 - 40:384 - 4] - 40).max(), 4)
        self.assertLess(np.abs(row[384 + 4:384 + 40] - 90).max(), 4)

    def test_default_lights_mode_is_unchanged(self):
        self.add_lights()
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        default = (self.root / "brand/upscaled/x-dark.webp").read_bytes()
        self.crops["x"]["nightLightsMode"] = "header"
        (self.root / "brand/tools/crops.json").write_text(json.dumps(self.crops))
        r = self.run_upscale("x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual((self.root / "brand/upscaled/x-dark.webp").read_bytes(), default)
        # and inside the mask it is the night header's Lanczos 4x, as before
        night = np.asarray(scene_images()[2].resize((W * 4, H * 4), Image.LANCZOS), float)
        master = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)
        self.assertLess(np.abs(master[80:200, 200:560] - night[80:200, 200:560]).mean(), 2.0)

    def test_no_dark_ring_round_a_moon(self):
        # the flat day holds a moon with a dark rim round it (ourostack's did, #294) and the night-light mask covers only
        # the disc: where the master switches from the night header to the transfer of the flat day at the mask's edge,
        # the rim showed as a dark ring; light_falloff gives the transfer the night header's broad light there
        yy, xx = np.mgrid[0:H, 0:W]
        d = np.hypot(xx - 120, yy - 30)
        sky = np.full((H, W, 3), (150, 175, 215), float)
        flat = np.where((d < 4)[..., None], 255, sky - 90 * np.exp(-((d - 6) / 2) ** 2)[..., None]).clip(0, 255).astype(np.uint8)
        night = np.stack([10 + 0 * d, 25 + 0 * d, 60 + 0 * d], -1) + 25 * np.exp(-np.clip(d - 4, 0, None) / 2)[..., None]
        night = np.where((d < 4)[..., None], 235, night).clip(0, 255).astype(np.uint8)
        mask = ((d < 4.5) * 255).astype(np.uint8)
        files = {"headers/x.webp": webp(Image.fromarray(sky.astype(np.uint8))), "headers/x-dark.webp": webp(Image.fromarray(night)),
                 "flat/x.webp": webp(Image.fromarray(flat)), "flat/x-lights.webp": webp(Image.fromarray(mask))}
        for rel, data in files.items():
            (self.root / "brand" / rel).write_bytes(data)
        self.prov = [e for e in self.prov if e["file"] not in files] + [{"file": r, "sha256": sha(b)} for r, b in files.items()]
        self.crops["x"]["nightLights"] = "flat/x-lights.webp"
        self.write()
        Image.fromarray(sky.astype(np.uint8)).resize((W * 4, H * 4), Image.LANCZOS).save(self.reuse / "x.png")
        Image.fromarray(flat).resize((W * 4, H * 4), Image.LANCZOS).save(self.reuse / "x-dark-flat.png")
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        master = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("L"), float)
        head = np.asarray(Image.open(self.root / "brand/headers/x-dark.webp").convert("L").resize((W * 4, H * 4), Image.LANCZOS), float)
        gy, gx = np.mgrid[0:H * 4, 0:W * 4]
        d4 = np.hypot(gx - 480, gy - 120)
        for q in range(20, 60, 4):
            ring = (d4 >= q) & (d4 < q + 4)
            self.assertGreater(master[ring].mean(), head[ring].mean() - 3, f"dark ring {q} px out")

    def test_unknown_lights_mode_is_refused(self):
        self.add_lights("blend")
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nightLightsMode", r.stdout + r.stderr)

    def test_flat_day_without_matching_provenance_is_refused(self):
        self.prov = [e for e in self.prov if e["file"] != "flat/x.webp"] + [{"file": "flat/x.webp", "sha256": "0" * 64}]
        self.write()
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("provenance", r.stdout + r.stderr)

    def test_both_night_options_are_refused(self):
        self.crops["x"]["nightFromDay"] = True
        self.write()
        r = self.run_upscale("x")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("both nightFromDay and nightFromFlatDay", r.stdout + r.stderr)

    def test_flat_day_must_be_header_size(self):
        (self.root / "brand/flat/x.webp").write_bytes(webp(scene_images()[1].resize((W // 2, H // 2))))
        self.prov = [e if e["file"] != "flat/x.webp" else {"file": "flat/x.webp", "sha256": sha((self.root / "brand/flat/x.webp").read_bytes())} for e in self.prov]
        self.write()
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not the header's", r.stdout + r.stderr)


class KeepFigureEdges(unittest.TestCase):
    """upscale.keep_figure_edges on a hand-made figure mask: it needs only numpy and scipy, not OpenCV."""

    def setUp(self):
        sys.path.insert(0, str(TOOLS))
        import upscale
        self.up = upscale

    def tearDown(self):
        sys.path.remove(str(TOOLS))

    def test_thin_bright_disc_keeps_its_size_and_place(self):
        y, x = np.mgrid[0:200, 0:200]
        disc = (x - 100) ** 2 + (y - 100) ** 2 <= 10 ** 2  # a 20 px ball on a 4x master: 5 px at the header
        day_up = np.where(disc, 240.0, 100.0)[..., None].repeat(3, 2)
        # the transfer's output: the night's light, but the ball shrunk to 6 px radius
        shrunk = (x - 100) ** 2 + (y - 100) ** 2 <= 6 ** 2
        out = np.where(shrunk, 100.0, 20.0)[..., None].repeat(3, 2)
        res = self.up.keep_figure_edges(out, day_up, [disc])[..., 0]
        lit = res > (res[100, 100] + res[100, 150]) / 2
        self.assertAlmostEqual(lit.sum() / disc.sum(), 1.0, delta=0.1)
        self.assertLess(np.hypot(*(np.array([y[lit].mean(), x[lit].mean()]) - [100, 100])), 0.5)
        self.assertLess(res[100, 100], 240)  # and it is lit by the night's light, not the day's
        self.assertAlmostEqual(res[100, 100], out[100, 100, 0], delta=15)  # at the brightness the transfer gave its core, not dragged towards the sky

    def test_figure_edge_stays_where_the_day_has_it_and_stays_sharp(self):
        y, x = np.mgrid[0:200, 0:200]
        inside = (x >= 100) & (x < 110)  # a thin bright bar with hard day edges
        day_up = np.where(inside, 200.0, 100.0)[..., None].repeat(3, 2)
        soft = np.where((x >= 103) & (x < 108), 90.0, 40.0)  # the transfer shrank it: edges 3 px in and 2 px off, soft
        out = np.convolve(soft[0], np.ones(5) / 5, "same")[None].repeat(200, 0)[..., None].repeat(3, 2)
        res = self.up.keep_figure_edges(out, day_up, [inside])[100, :, 0]
        self.assertGreater(res[99:111].max() - res[95], 30)
        lit = res > (res[104] + res[95]) / 2
        self.assertEqual(np.flatnonzero(lit[90:120]).tolist(), list(range(10, 20)))
        self.assertLess(np.abs(np.diff(res))[96:114].max() / (res[104] - res[95]), 1.01)


class JointRatio(unittest.TestCase):
    """upscale.joint_ratio_lit: each side of an outline takes its own side's night light, with no band of the other's."""

    def setUp(self):
        sys.path.insert(0, str(TOOLS))
        import upscale
        self.up = upscale

    def tearDown(self):
        sys.path.remove(str(TOOLS))

    def test_no_band_of_the_other_sides_light_beside_a_sharper_day_master_edge(self):
        w, h = 32, 16
        fig_d, sky_d = np.array([40, 120, 90.]), np.array([205, 205, 225.])
        fig_n, sky_n = np.array([30, 115, 100.]), np.array([30, 62, 112.])  # contrast inverts: the figure is brighter at night

        def header(f, s):  # the outline falls inside header column 16: a 50/50 mix there
            a = np.zeros((h, w, 3))
            a[:, :16], a[:, 16], a[:, 17:] = f, 0.5 * f + 0.5 * s, s
            return Image.fromarray(a.round().astype(np.uint8))
        day, night = header(fig_d, sky_d), header(fig_n, sky_n)
        day_up = np.zeros((h * 4, w * 4, 3), np.float32)  # Real-ESRGAN draws the outline as a hard step mid-pixel
        day_up[:, :66], day_up[:, 66:] = fig_d, sky_d
        row = self.up.joint_ratio_lit(day_up, day, night)[32]
        self.assertLess(np.abs(row[66:80] - sky_n).max(), 2)
        self.assertLess(np.abs(row[52:66] - fig_n).max(), 2)
        # the guided-filter ratio leaves a band of the figure's light over the sky beside it, which this mode is for
        self.assertGreater(np.abs(self.up.ratio_lit(day_up, day, night)[32][66:70, 1] - sky_n[1]).max(), 6)


class NightFromDayLights(Scratch):
    """nightLights on a nightFromDay night: a pale head nearly the colour of a pale day sky glows against a dark night
    sky, more contrast than the transfer's gain cap can make (without the mask its master is refused, SSIM 0.9457), so
    only the mask keeps it lit."""

    def setUp(self):
        super().setUp()
        yy, xx = np.mgrid[0:H, 0:W]
        head = np.hypot(xx - 96, yy - 36) < 14
        day = np.where(head[..., None], (215, 200, 190), (205, 210, 220)).astype(np.uint8)
        night = np.where(head[..., None], (235, 190, 140), (15, 25, 65)).astype(np.uint8)
        mask = (np.hypot(xx - 96, yy - 36) < 18).astype(np.uint8) * 255
        files = {"headers/x.webp": webp(Image.fromarray(day)), "headers/x-dark.webp": webp(Image.fromarray(night)),
                 "flat/x-lights.webp": webp(Image.fromarray(mask))}
        for rel, data in files.items():
            (self.root / "brand" / rel).write_bytes(data)
        self.prov = [{"file": r, "sha256": sha(b)} for r, b in files.items()]
        self.crops = {"x": {"wide": 96, "phone": 96, "nightFromDay": True, "nightLights": "flat/x-lights.webp", "nightLightsMode": "ratio"}}
        self.write()
        Image.fromarray(day).resize((W * 4, H * 4), Image.NEAREST).save(self.reuse / "x.png")
        self.head4 = np.hypot(*(np.mgrid[0:H * 4, 0:W * 4] - np.array([144, 384])[:, None, None])) < 48

    def test_lit_figure_keeps_its_night_glow(self):
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertEqual(entry["lightsFrom"], {"file": "flat/x-lights.webp", "sha256": self.prov[2]["sha256"], "mode": "ratio"})
        self.assertIn("nightFromDay", entry["operation"])
        self.assertIn("nightLightsMode ratio", entry["operation"])
        self.assertEqual(entry["alsoFrom"]["file"], "upscaled/x.webp")
        head = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)[self.head4].mean(0)
        self.assertLess(np.abs(head - (235, 190, 140)).max(), 6, head)


@unittest.skipUnless(importlib.util.find_spec("cv2"), "figure registries are snapped with OpenCV")
class FigureRegistry(Scratch):
    """A scene with brand/figures/<scene>.json gets the night header's light sources from Real-ESRGAN, like its day."""

    def setUp(self):
        super().setUp()
        # a lit patch (x 40 to 60) on the dark left half, a figure on the right half; the figure counts as thin here
        d = np.zeros((H, W, 3), np.uint8); n = np.zeros((H, W, 3), np.uint8)
        d[:, :96], d[:, 96:], n[:, :96], n[:, 96:] = 200, 100, 30, 90
        n[:, 40:60] = 220
        files = {"headers/x.webp": webp(Image.fromarray(d)), "headers/x-dark.webp": webp(Image.fromarray(n)),
                 "flat/x.webp": webp(Image.fromarray(d))}
        for rel, data in files.items():
            (self.root / "brand" / rel).write_bytes(data)
        self.prov = [e for e in self.prov if e["file"] not in files] + [{"file": r, "sha256": sha(b)} for r, b in files.items()]
        Image.fromarray(d).resize((W * 4, H * 4), Image.NEAREST).save(self.reuse / "x.png")
        Image.fromarray(d).resize((W * 4, H * 4), Image.NEAREST).save(self.reuse / "x-dark-flat.png")
        Image.fromarray(n).resize((W * 4, H * 4), Image.NEAREST).save(self.reuse / "x-dark-header.png")  # its Real-ESRGAN 4x
        mask = np.zeros((H, W), np.uint8)
        mask[:, 30:70] = 255
        data = webp(Image.fromarray(mask))
        (self.root / "brand/flat/x-lights.webp").write_bytes(data)
        self.prov.append({"file": "flat/x-lights.webp", "sha256": sha(data)})
        self.crops["x"]["nightLights"] = "flat/x-lights.webp"
        self.write()

    def register(self):
        poly = [[1536, 0], [3072, 0], [3072, 1152], [1536, 1152]]
        (self.root / "brand/figures").mkdir()
        (self.root / "brand/figures/x.json").write_text(json.dumps({"figures": [{"name": "right", "kind": "prop", "band": 6, "seeds": [], "polygon": poly}]}))
        src = (self.root / "brand/tools/upscale.py").read_text()
        for old, new in (("THIN = 12 ", "THIN = 2000 "), ("SHRUNK = 0.8 ", "SHRUNK = 2 "), ("FLOOR = 0.95", "FLOOR = 0.9")):
            src = src.replace(old, new)  # the right half counts as a shrunk thin part; SSIM says little about 3 flat colours
        (self.root / "brand/tools/upscale.py").write_text(src)
        shutil.copy(TOOLS / "outline_parity.py", self.root / "brand/tools/outline_parity.py")

    def lit_edge_step(self):
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        row = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("L"), float)[144]
        return np.abs(np.diff(row[150:170])).max()  # the patch's left edge at x = 160, a 30 to 220 step in the night

    def test_night_lights_paste_keeps_a_sharp_edge(self):
        self.register()
        self.assertGreater(self.lit_edge_step(), 0.8 * (220 - 30))

    def test_scene_without_a_registry_has_no_figure_masks(self):
        sys.path.insert(0, str(TOOLS))
        try:
            import upscale
            self.assertIsNone(upscale.figure_masks("no-such-scene", np.zeros((8, 8, 3), np.float32)))
        finally:
            sys.path.remove(str(TOOLS))


class TestTimeAugmentation(Scratch):
    """--tta: Real-ESRGAN runs with -x, and the master's operation says so."""

    def run_fake_esrgan(self, *flags):
        fake = self.root / "fake-esrgan"
        args_log = self.root / "esrgan-args.json"
        args_log.write_text("[]")
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, sys\nfrom PIL import Image\n"
            f"p = {str(args_log)!r}\n"
            "calls = json.loads(open(p).read()); calls.append(sys.argv[1:]); json.dump(calls, open(p, 'w'))\n"
            "a = sys.argv\nsrc = Image.open(a[a.index('-i') + 1])\n"
            "src.resize((src.width * 4, src.height * 4), Image.LANCZOS).save(a[a.index('-o') + 1])\n")
        fake.chmod(0o755)
        r = subprocess.run([sys.executable, str(self.root / "brand/tools/upscale.py"), *flags, "x"], capture_output=True, text=True,
                           env={**os.environ, "REALESRGAN": str(fake)})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        prov = {e["file"]: e for e in json.loads((self.root / "brand/provenance.json").read_text())}
        return json.loads(args_log.read_text()), prov["upscaled/x.webp"]["operation"], prov["upscaled/x-dark.webp"]["operation"]

    def test_tta_passes_x_and_is_recorded(self):
        calls, day_op, night_op = self.run_fake_esrgan("--tta")
        self.assertGreaterEqual(len(calls), 2)
        for args in calls:
            self.assertIn("-x", args)
        self.assertIn("test-time augmentation", day_op)
        self.assertIn("test-time augmentation", night_op)

    def test_default_run_has_no_tta(self):
        calls, day_op, night_op = self.run_fake_esrgan()
        self.assertGreaterEqual(len(calls), 2)
        for args in calls:
            self.assertNotIn("-x", args)
        self.assertNotIn("test-time augmentation", day_op)
        self.assertNotIn("test-time augmentation", night_op)


class EsrganMix(Scratch):
    """esrganMix: the master is that share of Real-ESRGAN's 4x and the rest the source's Lanczos 4x, and says so."""

    def run_fake_esrgan(self):
        fake = self.root / "fake-esrgan"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import sys\nimport numpy as np\nfrom PIL import Image\n"
            "a = sys.argv\nsrc = Image.open(a[a.index('-i') + 1]).convert('RGB')\n"
            "up = np.asarray(src.resize((src.width * 4, src.height * 4), Image.LANCZOS), np.float32) + 12\n"
            "Image.fromarray(up.clip(0, 255).astype(np.uint8)).save(a[a.index('-o') + 1])\n")
        fake.chmod(0o755)
        return subprocess.run([sys.executable, str(self.root / "brand/tools/upscale.py"), "x"], capture_output=True, text=True,
                              env={**os.environ, "REALESRGAN": str(fake)})

    def test_mix_takes_its_share_of_the_lanczos_4x_and_is_recorded(self):
        self.crops["x"]["esrganMix"] = 0.75
        self.write()
        r = self.run_fake_esrgan()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        header = Image.open(self.root / "brand/headers/x.webp").convert("RGB")
        lanczos = np.asarray(header.resize((W * 4, H * 4), Image.LANCZOS), np.float32)
        master = np.asarray(Image.open(self.root / "brand/upscaled/x.webp").convert("RGB"), np.float32)
        lift = float((master - lanczos)[(lanczos > 20) & (lanczos < 230)].mean())
        self.assertAlmostEqual(lift, 0.75 * 12, delta=1.5)
        prov = {e["file"]: e for e in json.loads((self.root / "brand/provenance.json").read_text())}
        self.assertEqual(prov["upscaled/x.webp"]["esrganMix"], 0.75)
        self.assertIn("esrganMix", prov["upscaled/x.webp"]["operation"])
        self.assertNotIn("esrganMix", prov["upscaled/x-dark.webp"])

    def test_mix_out_of_range_is_refused(self):
        for bad in (0.3, 1.5, True, "0.8"):
            self.crops["x"]["esrganMix"] = bad
            self.write()
            r = self.run_fake_esrgan()
            self.assertNotEqual(r.returncode, 0, bad)
            self.assertIn("esrganMix", r.stderr)


def inverted_contrast_scene():
    """A figure darker than its bright day sky, brighter than its dark night sky (the case that halos under plain transfer),
    at production header width 1536x192 (4x master 6144x768) so transfer and figure_gain operate at real scale."""
    w, h = 1536, 192
    y4, x4 = np.mgrid[0:h * 4, 0:w * 4]
    mask4 = (x4 >= 2000) & (x4 < 4144) & (y4 >= 192) & (y4 < 576)
    tex = 14.0 * np.sin(x4 / 4.0) * np.cos(y4 / 4.0)
    sky_day = np.stack([215 + 6 * np.sin(x4 / 80.0), 220 + 4 * np.cos(y4 / 60.0), 225 + 4 * np.sin(x4 / 90.0)], -1)
    fig_day = np.stack([72 + tex, 96 + tex, 72 + tex], -1)
    day_up = np.where(mask4[..., None], fig_day, sky_day).clip(0, 255).astype(np.uint8)
    sky_night = np.stack([14 + 2 * np.sin(x4 / 80.0), 20 + 2 * np.cos(y4 / 60.0), 42 + 3 * np.sin(x4 / 90.0)], -1)
    fig_night = np.stack([135 + 1.5 * tex, 180 + 1.5 * tex, 135 + 1.5 * tex], -1)
    night_up = np.where(mask4[..., None], fig_night, sky_night).clip(0, 255).astype(np.uint8)
    day_im = Image.fromarray(day_up)
    night_hdr = Image.fromarray(night_up).resize((w, h), Image.LANCZOS)
    return day_im, day_im.resize((w, h), Image.LANCZOS), night_hdr, mask4


class FigureCorrection(unittest.TestCase):
    """upscale.figure_correct on a contrast-inverted figure: needs only numpy and scipy, not OpenCV."""

    def setUp(self):
        sys.path.insert(0, str(TOOLS))
        import relight_transfer
        import upscale
        self.up = upscale
        self.rt = relight_transfer

    def tearDown(self):
        sys.path.remove(str(TOOLS))

    def test_halo_suppressed_across_contrast_inverted_figure_boundary(self):
        day_up, _, night_hdr, mask4 = inverted_contrast_scene()
        day_arr = np.asarray(day_up, np.float32)
        header_up = np.asarray(night_hdr.resize(day_up.size, Image.LANCZOS), np.float32)
        plain = np.asarray(self.rt.transfer(day_up, night_hdr), np.float32)
        corr = self.up.figure_correct(plain, day_arr, header_up, mask4)

        # Halo band just outside the figure's vertical edges (16..64 px outside at 4x): plain transfer glows, corrected stays dark
        outside_band = np.zeros(mask4.shape, bool)
        outside_band[240:528, 2000 - 64:2000 - 16] = True
        outside_band[240:528, 4144 + 16:4144 + 64] = True
        plain_halo = np.abs(plain[outside_band] - header_up[outside_band]).mean()
        corr_halo = np.abs(corr[outside_band] - header_up[outside_band]).mean()
        self.assertGreater(plain_halo, 25.0)
        self.assertLess(corr_halo, 4.0)
        self.assertLess(corr_halo, 0.1 * plain_halo)

        # Outer 3-header-px margin right outside the edge (1..12 px outside at 4x): backdrop extension clears figure_gain's margin glow
        margin_out = np.zeros(mask4.shape, bool)
        margin_out[240:528, 2000 - 12:2000 - 1] = True
        margin_out[240:528, 4144 + 1:4144 + 12] = True
        sky_target = np.array([14.0, 20.0, 42.0])
        matte, _ = self.up.soften_masks(mask4, day_arr)
        step2_only = (plain + 4.0) * np.exp(self.up.figure_gain(plain, header_up, matte)) - 4.0
        step2_margin = np.abs(step2_only[margin_out] - sky_target).mean()
        corr_margin = np.abs(corr[margin_out] - sky_target).mean()
        self.assertGreater(step2_margin, 20.0)
        self.assertLess(corr_margin, 15.0)
        self.assertLess(corr_margin, 0.5 * step2_margin)

        # Inner rim just inside the figure (16..64 px inside at 4x): plain transfer dulls, corrected restores the glow
        inside_band = np.zeros(mask4.shape, bool)
        inside_band[240:528, 2000 + 16:2000 + 64] = True
        inside_band[240:528, 4144 - 64:4144 - 16] = True
        plain_rim = np.abs(plain[inside_band] - header_up[inside_band]).mean()
        corr_rim = np.abs(corr[inside_band] - header_up[inside_band]).mean()
        self.assertGreater(plain_rim, 50.0)
        self.assertLess(corr_rim, 12.0)

        # Sharp positive step sits right on the day master's exact edge (1999 -> 2000), un-inverting plain transfer's negative step
        plain_step = plain[384, 2000, 1] - plain[384, 1999, 1]
        corr_diffs = np.diff(corr[384, 1996:2004, 1])
        self.assertLess(plain_step, -50.0)
        self.assertEqual(int(np.argmax(corr_diffs)), 3)  # transition 1999 -> 2000
        self.assertGreater(corr_diffs[3], 100.0)

        # Beyond FIGURE_BAND + FIGURE_FADE (48 px at 1536 wide = 192 px at 4x), output stays identical to plain transfer
        self.assertTrue(np.allclose(corr[:, :1800], plain[:, :1800], atol=1e-4))

        # SSIM against the night header rises substantially and clears the 0.95 floor
        plain_im = Image.fromarray(plain.round().clip(0, 255).astype(np.uint8))
        corr_im = Image.fromarray(corr.round().clip(0, 255).astype(np.uint8))
        plain_ssim = self.up.luma_ssim(night_hdr, plain_im.resize(night_hdr.size, Image.LANCZOS))
        corr_ssim = self.up.luma_ssim(night_hdr, corr_im.resize(night_hdr.size, Image.LANCZOS))
        self.assertLess(plain_ssim, self.up.FLOOR)
        self.assertGreaterEqual(corr_ssim, self.up.FLOOR)

    def test_edge_zone_unmix_prevents_glass_rim_glare_and_keeps_offline_highlight(self):
        day_up, _, night_hdr, mask4 = inverted_contrast_scene()
        day_arr = np.asarray(day_up, np.float32).copy()
        sky_day = np.array([215.0, 220.0, 225.0], np.float32)
        fig_day = np.array([72.0, 96.0, 72.0], np.float32)
        sky_night = np.array([14.0, 20.0, 42.0], np.float32)
        fig_night = np.array([135.0, 180.0, 135.0], np.float32)
        # Upper left edge (within MIN_IN = 2 header px = 8 master px): glass rim reflecting bright day sky (alpha = 0.4 on the F-B line)
        day_arr[240:360, 2000:2006] = 0.4 * fig_day + 0.6 * sky_day
        # Lower left edge (same edge zone): chromatic off-line specular highlight (high residual from F-B line)
        day_arr[410:530, 2000:2006] = np.array([245.0, 40.0, 220.0], np.float32)
        day_mod = Image.fromarray(day_arr.round().clip(0, 255).astype(np.uint8))
        header_up = np.asarray(night_hdr.resize(day_mod.size, Image.LANCZOS), np.float32)
        plain = np.asarray(self.rt.transfer(day_mod, night_hdr), np.float32)
        corr = self.up.figure_correct(plain, day_arr, header_up, mask4)

        # Without edge-zone unmix, multiplying the day sky reflection by figure gain blasts the rim well above fig_night;
        # with unmix, it lands cleanly between sky_night and fig_night near 0.4 * fig_night + 0.6 * sky_night
        matte, _ = self.up.soften_masks(mask4, day_arr)
        step2_only = (plain + 4.0) * np.exp(self.up.figure_gain(plain, header_up, matte)) - 4.0
        expected_rim = 0.4 * fig_night + 0.6 * sky_night
        glass_rim = corr[250:350, 2001:2005]
        self.assertGreater(step2_only[250:350, 2001:2005, 1].mean(), fig_night[1] + 50.0)
        self.assertLess(glass_rim[..., 1].mean(), fig_night[1] - 50.0)
        self.assertGreater(glass_rim[..., 1].mean(), sky_night[1] + 40.0)
        self.assertLess(np.abs(glass_rim - expected_rim).mean(), 25.0)

        # Off-line chromatic specular highlight is NOT flattened onto the green-figure/blue-sky line (keeps red above green)
        glint = corr[420:520, 2001:2005]
        self.assertGreater((glint[..., 0] - glint[..., 1]).mean(), 40.0)

    def test_empty_union_returns_transfer_unchanged(self):
        a = np.full((64, 64, 3), 50.0, np.float32)
        b = np.full((64, 64, 3), 120.0, np.float32)
        res = self.up.figure_correct(a, b, b, np.zeros((64, 64), bool))
        self.assertTrue(np.array_equal(res, a))


class NightFigureCorrectionConfig(Scratch):
    """CLI validation and default nightFromDay backwards compatibility (needs no OpenCV)."""

    def test_missing_registry_is_refused(self):
        self.crops["x"] = {"wide": 96, "phone": 96, "nightFromDay": True, "nightFigureCorrection": True}
        self.write()
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("figures/x.json", r.stdout + r.stderr)
        self.assertIn("missing", r.stdout + r.stderr)

    def test_empty_registry_is_refused(self):
        self.crops["x"] = {"wide": 96, "phone": 96, "nightFromDay": True, "nightFigureCorrection": True}
        (self.root / "brand/figures").mkdir()
        (self.root / "brand/figures/x.json").write_text(json.dumps({"figures": []}))
        self.write()
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("no figures", r.stdout + r.stderr)

    def test_figure_correction_without_built_night_is_refused(self):
        self.crops["x"] = {"wide": 96, "phone": 96, "nightFigureCorrection": True}
        self.write()
        r = self.run_upscale("x")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nightFigureCorrection", r.stdout + r.stderr)

    def test_non_boolean_figure_correction_is_refused(self):
        self.crops["x"] = {"wide": 96, "phone": 96, "nightFromDay": True, "nightFigureCorrection": "yes"}
        self.write()
        r = self.run_upscale("x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nightFigureCorrection", r.stdout + r.stderr)

    def test_default_night_from_day_is_unchanged(self):
        # Use the unstriped base as the day header so nightFromDay's transfer matches the night header
        _, flat, _ = scene_images()
        data = webp(flat)
        (self.root / "brand/headers/x.webp").write_bytes(data)
        self.prov = [e if e["file"] != "headers/x.webp" else {"file": "headers/x.webp", "sha256": sha(data)} for e in self.prov]
        flat.resize((W * 4, H * 4), Image.LANCZOS).save(self.reuse / "x.png")
        self.crops["x"] = {"wide": 96, "phone": 96, "nightFromDay": True}
        self.write()
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertNotIn("figuresFrom", entry)
        self.assertNotIn("nightFigureCorrection", entry["operation"])
        sys.path.insert(0, str(TOOLS))
        try:
            from relight_transfer import transfer
            day_up = Image.open(self.root / "brand/upscaled/x.webp").convert("RGB")
            night = Image.open(self.root / "brand/headers/x-dark.webp").convert("RGB")
            expected = np.asarray(transfer(day_up, night), float)
            actual = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)
            self.assertLess(np.abs(actual - expected).mean(), 1.0)
        finally:
            sys.path.remove(str(TOOLS))


@unittest.skipUnless(importlib.util.find_spec("cv2"), "figure registries are snapped with OpenCV")
class NightFigureCorrectionEndToEnd(Scratch):
    """End-to-end nightFigureCorrection with brand/figures/<scene>.json and outline_parity.snap."""

    def setUp(self):
        super().setUp()
        day_up, day_hdr, night_hdr, self.mask4 = inverted_contrast_scene()
        self.night_hdr = night_hdr
        files = {"headers/x.webp": webp(day_hdr), "headers/x-dark.webp": webp(night_hdr), "flat/x.webp": webp(day_hdr)}
        for rel, data in files.items():
            (self.root / "brand" / rel).write_bytes(data)
        self.prov = [e for e in self.prov if e["file"] not in files] + [{"file": r, "sha256": sha(b)} for r, b in files.items()]
        day_up.save(self.reuse / "x.png")
        day_up.save(self.reuse / "x-dark-flat.png")
        # 3072-wide coordinates matching [2000..4144, 192..576] at 6144x768 (half scale)
        poly = [[1000, 96], [2072, 96], [2072, 288], [1000, 288]]
        (self.root / "brand/figures").mkdir()
        reg_bytes = json.dumps({"figures": [{"name": "box", "kind": "prop", "band": 6, "seeds": [[1536, 192]], "polygon": poly}]}).encode()
        (self.root / "brand/figures/x.json").write_bytes(reg_bytes)
        self.reg_sha = sha(reg_bytes)
        shutil.copy(TOOLS / "outline_parity.py", self.root / "brand/tools/outline_parity.py")

    def test_night_from_day_figure_correction_removes_halo_and_records_figures_from(self):
        self.crops["x"] = {"wide": 768, "phone": 768, "nightFromDay": True, "nightFigureCorrection": True}
        self.write()
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertEqual(entry["figuresFrom"], {"file": "figures/x.json", "sha256": self.reg_sha})
        self.assertIn("nightFigureCorrection", entry["operation"])
        master = np.asarray(Image.open(self.root / "brand/upscaled/x-dark.webp").convert("RGB"), float)
        header_up = np.asarray(self.night_hdr.resize((1536 * 4, 192 * 4), Image.LANCZOS), float)
        outside = np.zeros(self.mask4.shape, bool)
        outside[240:528, 2000 - 64:2000 - 16] = True
        outside[240:528, 4144 + 16:4144 + 64] = True
        self.assertLess(np.abs(master[outside] - header_up[outside]).mean(), 4.0)

    def test_registry_present_without_opt_in_keeps_default_night_from_day(self):
        # Even when brand/figures/x.json exists, default nightFromDay stays pure transfer unless nightFigureCorrection is true
        self.crops["x"] = {"wide": 768, "phone": 768, "nightFromDay": True}
        self.write()
        # Plain transfer drops under 0.95 SSIM on this inverted scene, proving it is NOT running figure_correct
        r = self.run_upscale("x", "x-dark")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("SSIM", r.stdout + r.stderr)

    def test_night_from_flat_day_with_figure_correction_records_both_sources(self):
        self.crops["x"] = {"wide": 768, "phone": 768, "nightFromFlatDay": "flat/x.webp", "nightFigureCorrection": True}
        self.write()
        r = self.run_upscale("x", "x-dark")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entry = next(e for e in json.loads((self.root / "brand/provenance.json").read_text()) if e["file"] == "upscaled/x-dark.webp")
        self.assertEqual(entry["alsoFrom"]["file"], "flat/x.webp")
        self.assertEqual(entry["figuresFrom"], {"file": "figures/x.json", "sha256": self.reg_sha})
        self.assertIn("nightFigureCorrection", entry["operation"])


if __name__ == "__main__":
    unittest.main()
