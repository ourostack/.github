#!/usr/bin/env python3
"""Make the 4x masters in brand/upscaled/ that derive.py cuts the large site widths from.

    python3 brand/tools/upscale.py                      # every scene in crops.json
    python3 brand/tools/upscale.py labs desk            # just these
    python3 brand/tools/upscale.py --reuse DIR          # take DIR/<scene>.png instead of running Real-ESRGAN
    python3 brand/tools/upscale.py --master labs=PATH@190 labs
                                                        # upscale the lossless 1536x1024 master at PATH,
                                                        # then cut the header's rows (from row 190) at 4x
    python3 brand/tools/upscale.py flow-review-dark     # a night built from its day's master (below)
    python3 brand/tools/upscale.py --reuse DIR labs-dark  # with DIR/labs-dark-flat.png: a nightFromFlatDay night
    python3 brand/tools/upscale.py --tta factory        # Real-ESRGAN with test-time augmentation (below)

The headers are 1536 px wide, which is fewer pixels than a full-width hero has on
a 2x laptop or a 4K screen. Each scene is upscaled 4x with Real-ESRGAN
(realesrgan-x4plus, realesrgan-ncnn-vulkan) from the best source there is: the
lossless master when it is kept, otherwise the header itself. Nothing is
recomposed: the output must be exactly 4x the header, and, Lanczos-downsized
back to the header's size, match it with a luma SSIM (Gaussian, sigma 1.5) of at
least 0.95, or the scene is refused. The result is written as WebP q90 (a night
scene, <scene>-dark, as WebP q100: q90 drops more of the fine low-contrast detail
of a dark picture) with a provenance entry naming its source and that source's
sha256, the operation and the SSIM it passed. Then run derive.py.

--tta runs Real-ESRGAN with test-time augmentation (realesrgan-ncnn-vulkan -x):
the mean of its runs on 8 flips and rotations of the input, about 8 times slower.
Detail the model invents in one orientation averages away, so the 4x stays closer
to its source where a scene is soft and low in contrast (out-of-focus windows,
faint floor reflections): factory's day went from SSIM 0.930 to 0.951
(2026-12-11). The operation records it. Use it when a scene is refused for SSIM,
before changing anything else; never lower the floor.

A scene may set "esrganMix": m in crops.json (0.5 to 1): its master is then m
of Real-ESRGAN's 4x and 1 - m of the same source's Lanczos 4x, recorded in the
operation and as esrganMix in its provenance entry (audit.mjs checks the two agree).
Use it only after --tta, for a scene whose soft, out-of-focus backdrop Real-ESRGAN
redraws with crisp lines and grain the picture lacks: m365crawl's catalogue-drawer
wall came out at SSIM 0.9347 with --tta (0.83 to 0.88 on the wall itself), and 0.8
of it took the scene to 0.9522 (2026-12-12). The floor still applies to the mix;
never lower it. A night built from its day's master inherits the day's mix.

A night scene (<scene>-dark) whose day twin sets "nightFromDay": true in
crops.json is not upscaled on its own. Real-ESRGAN invents fine texture and
glyph-like specks differently in a day and its night, so two separate upscales
stop matching at the sizes cut from them even when the headers match. Instead
its master is the day's committed 4x master given the night header's light and
colour by relight_transfer.py, so every night size has the day's exact
structure. Set it for a night made by light transfer of its day (the night
header is the day's drawing under new light); a night drawn on its own keeps
its own upscale. Upscaling such a day rebuilds its night master after it, and
a night whose day master was made from an older day header is refused until
the day is upscaled again.

A night whose day twin sets "nightFromFlatDay": "flat/<scene>.webp" is built the
same way from a flattened copy of the day instead: a committed WebP at header
size (with its own provenance entry) that is the day's drawing with its sun
pattern removed (beams, stripes, hard leaf and frame shadows). Its master is
Real-ESRGAN's 4x of that flat day given the night header's light and colour by
relight_transfer.py; wherever the flat day equals the day (every prop it kept
unflattened) the day's own 4x master is used instead, so the night shares the
day's exact upscaled detail there (two Real-ESRGAN runs differ in fine detail),
which also requires the day's master to be current. Use it for a night made by light transfer onto a flattened
day: nightFromDay would bring the day's sun pattern back into every night size,
and a separate Real-ESRGAN run on the dark night header invents detail the day
lacks. The flat day's own 4x is checked against it with the same SSIM floor,
and the master records the flat day as its second source (alsoFrom), so the
audit marks it stale when the flat day changes. The two options exclude each
other. A day with nightFromDay or nightFromFlatDay may also set "nightLights": "flat/<scene>-lights.png",
a greyscale mask at header size over the night's small light sources (lit lamp
shades, glowing eyes): they are smaller than the transfer's window, so inside
the mask the night master takes the night header itself (Lanczos 4x, feathered).
Keep it tight around those sources and use it for nothing else. Around the mask,
within one transfer window and fading out by three, the master's broad light
(log, coarser than 4 px at 1536 wide) is the night header's too wherever the day
is featureless (light_falloff; a lit figure or prop keeps the day's shading):
the switch from the night header to the transfer at the mask's edge left a dark
ring round ourostack's moon (#294), whose flat day held a moon with a dark rim. With
"nightLightsMode": "ratio" the mask instead keeps the day's 4x master given the
night header's colour per pixel: the day master times the night header's
per-channel gain over the day header, upsampled and smoothed without
crossing the day master's edges (a guided filter, 9 px windows at 4x). A lit
shape keeps the day master's sharp outline instead of the night header's soft
Lanczos 4x, for a mask that covers a lit figure or a lit edge rather than a
point of light. A nightFromDay night needs it where a figure glows against a sky
it matched by day: friends' frosted heads are nearly the overcast sky's colour by
day and glow warm against a navy sky at night, a contrast the transfer's gain cap
(MAX_GAIN) can't make, so its 4x took the crowns down to the sky's blue
(2026-12-11). "nightLightsMode": "ratio-joint" is the same gain, upsampled by joint
bilateral upsampling on the day master instead (Kopf et al., 2007): each 4x pixel
takes the gain of the header pixels round it, weighted by distance and by how close
each one's day colour is to the day master's own colour there, so a pixel on one
side of an outline takes only that side's light. The guided filter leaves a band
of the other side's light a few pixels wide along an outline wherever Real-ESRGAN
drew the day master's edge sharper than the header's: over app-shell's Ouro, whose
emerald head shares the navy night sky's red, it spread his head-top edge over 6 px
at 3072 wide and the WebP 3072 night kept 20% of the day's edge there (floor 25%);
ratio-joint keeps 31% (2026-12-12). nightFigureCorrection runs first and the mask after it.

A scene with a figure registry (brand/figures/<day>.json, the one outline_parity.py checks) gets two more things, and a
scene without one is built exactly as before. (1) The night header's light sources under "nightLights" come from
Real-ESRGAN's 4x of the night header, like the day, not from a smooth Lanczos 4x, so a lit edge is as sharp as the day's.
(2) A thin figure (no more than THIN px from its centre line to its edge at 3072 wide: an antenna and its ball, an arm)
whose lit area the transfer cut below SHRUNK of the day's gets the day master's own edge back: the transfer's smooth light
field and the night header's softer detail made a 3 to 5 px antenna ball 3 to 5 px smaller at night. Inside and along
such a figure the master is the day master times the night's light as a gain that is smooth inside the figure and smooth
outside it, stepping only at the day's edge (keep_figure_edges). A figure the transfer kept at the day's size, and a
figure thicker than THIN, is left as the transfer made it: a gain stepped at a large figure's edge made a stronger ridge
than the day's and moved it, and one stepped on a ball the transfer had kept moved its ridge.

A day with "nightFromDay": true or "nightFromFlatDay" may also set
"nightFigureCorrection": true (requires brand/figures/<day>.json). Where a figure
inverts contrast against its sky (darker than the day sky, brighter than the
night sky), relight_transfer's windowed contrast match spills light outside the
figure as a halo and dulls the figure's inner rim. With nightFigureCorrection
enabled, the transfer output inside the registered figures and within
FIGURE_BAND px outside them (36 px at 1536 wide, fading out over FIGURE_FADE =
12 px) is multiplied by a per-side log light gain (figure_gain) to match the
night header, smooth inside the figures and smooth outside them and stepping
only at the day master's edges (soften_masks); within FIGURE_MOUT = 3 px outside
the edge the corrected backdrop is extended from beyond 3 px (Gaussian sigma
2 px) and blended by the matte to clear figure_gain's margin glow; and in the
edge zone (FIGURE_MIN_IN = 2 px inside to 3 px outside), day pixels lying along
the line between the extended figure and backdrop day colours (residual at most
0.5 of their RGB distance, distance at least 60) are unmixed by projection into
the extended night figure and backdrop colours so a glass rim's day sky
reflection goes with the night sky instead of turning into a bright rim line.
The night master records brand/figures/<day>.json under figuresFrom in
provenance.json so audit.mjs checks that the registry and master stay in sync.

Real-ESRGAN on a GPU does not give the same bytes twice, so the committed WebP is
the record; rerunning makes a new one with a new sha256.

Needs Pillow, numpy, scipy and scikit-image, and Real-ESRGAN at $REALESRGAN or
~/.local/share/realesrgan/realesrgan-ncnn-vulkan (models beside it).
"""
import hashlib
import io
import json
import os
import subprocess
import sys
from datetime import date
from pathlib import Path

import numpy as np
from PIL import Image
from skimage.metrics import structural_similarity

from relight_transfer import RADIUS, transfer

ROOT = Path(__file__).resolve().parents[2]
BRAND = ROOT / "brand"
PROVENANCE = BRAND / "provenance.json"
CROPS = json.loads((BRAND / "tools" / "crops.json").read_text())
ESRGAN = Path(os.environ.get("REALESRGAN", Path.home() / ".local/share/realesrgan/realesrgan-ncnn-vulkan"))
MODEL = "realesrgan-x4plus"
FLOOR = 0.95

UPSCALE_APPROVAL = (
    "Ari asked for every undersized piece of art on ouroboros.bot and the Ouro UI site to be "
    "AI-upscaled, 2026-11-12 (relayed in the art-upscale brief): \"upscale all the art, and make it "
    "impossible to use too-small imagery\". Upscaled 4x with Real-ESRGAN only; checked to keep the "
    "same crop, subject and aspect as its source."
)

FLAT_NIGHT_APPROVAL = UPSCALE_APPROVAL.replace(
    "Upscaled 4x with Real-ESRGAN only; checked",
    "Real-ESRGAN's 4x of the day's flattened copy (its sun pattern removed) given only this night's light and "
    "colour, so the night has the day's shapes without the day's sunlight; checked")

NIGHT_APPROVAL = UPSCALE_APPROVAL.replace(
    "Upscaled 4x with Real-ESRGAN only; checked",
    "The day's 4x Real-ESRGAN master given only this night's light and colour, so the night has no texture "
    "the day lacks; checked")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def master_encoder(scene: str) -> str:
    return "Pillow WebP quality 100 method 6" if scene.endswith("-dark") else "Pillow WebP quality 90 method 6"


def encode_master(scene: str, up: Image.Image) -> bytes:
    """A night's master is WebP q100: a fixed-quality encoder spends few bits on low-contrast detail in dark areas, and
    WebP q90 kept 88% of ax-trail-map-dark's belly-line depth, q100 94% (2026-11-17). Lossless keeps all of it but is
    about 9 MB a night against q100's 2 MB, and after derive.py's night AVIF encode the two land within measurement
    noise of each other. A day's master stays WebP q90, so day files keep their bytes."""
    buf = io.BytesIO()
    if scene.endswith("-dark"):
        up.save(buf, "WEBP", quality=100, method=6)
    else:
        up.save(buf, "WEBP", quality=90, method=6)
    return buf.getvalue()


def luma_ssim(a: Image.Image, b: Image.Image) -> float:
    return float(structural_similarity(
        np.asarray(a.convert("L")), np.asarray(b.convert("L")), data_range=255,
        gaussian_weights=True, sigma=1.5, use_sample_covariance=False))


TTA = False  # --tta: Real-ESRGAN's test-time augmentation


def esrgan_desc() -> str:
    return (f"Real-ESRGAN ({MODEL}, realesrgan-ncnn-vulkan"
            + (", with test-time augmentation: the mean of its runs on 8 flips and rotations of the input" if TTA else "") + ")")


def esrgan(src: Image.Image, scratch: Path) -> Image.Image:
    scratch.mkdir(parents=True, exist_ok=True)
    inp, out = scratch / "in.png", scratch / "out.png"
    src.save(inp)
    subprocess.run([str(ESRGAN), "-i", str(inp), "-o", str(out), "-n", MODEL,
                    "-m", str(ESRGAN.parent / "models"), "-f", "png", *(["-x"] if TTA else [])], check=True, capture_output=True)
    return Image.open(out).convert("RGB")


MIX_MIN = 0.5  # esrganMix: the master stays at least this much Real-ESRGAN


def esrgan_mix(scene: str) -> float:
    """The share of Real-ESRGAN's 4x in the scene's master (crops.json esrganMix, default 1)."""
    return float(CROPS.get(scene, {}).get("esrganMix", 1.0))


def mix_with_lanczos(up: Image.Image, src: Image.Image, mix: float) -> Image.Image:
    """mix of Real-ESRGAN's 4x `up` and 1 - mix of `src`'s Lanczos 4x, so a soft backdrop keeps its source's softness."""
    if mix >= 1:
        return up
    lz = np.asarray(src.resize(up.size, Image.LANCZOS), np.float32)
    return Image.fromarray((mix * np.asarray(up, np.float32) + (1 - mix) * lz).round().clip(0, 255).astype(np.uint8))


def mix_operation(mix: float) -> str:
    """The esrganMix step's words for a master's provenance "operation", or "" without one."""
    if mix >= 1:
        return ""
    return (f"; mixed as {mix:g} of that 4x and {1 - mix:g} of the same source's Lanczos 4x (esrganMix in crops.json), "
            f"so a soft, out-of-focus backdrop keeps its source's softness instead of the crisp grain Real-ESRGAN draws on it")


LIGHTS_MODES = ("header", "ratio", "ratio-joint")
FALLOFF_SIGMA = 4  # light_falloff: the night header gives the light coarser than this, in px at 1536 wide
RATIO_RADIUS, RATIO_EPS = 4, 1e-4  # nightLightsMode "ratio": the gain's guided filter, 9 px windows at 4x


def guided(guide, src, r, eps):
    """He et al.'s guided filter: src smoothed in (2r+1)-px windows, but kept from crossing guide's edges."""
    from scipy.ndimage import uniform_filter
    box = lambda a: uniform_filter(a, 2 * r + 1, mode="reflect")
    mi, ms = box(guide), box(src)
    a = (box(guide * src) - mi * ms) / (box(guide * guide) - mi * mi + eps)
    return box(a) * guide + box(ms - a * mi)


def ratio_lit(day_up, day, night, r=RATIO_RADIUS, eps=RATIO_EPS):
    """The day's 4x master given the night header's colour: day_up times the night/day header gain per channel,
    upsampled to day_up's size and smoothed edge-aware (a guided filter on the day master's log luminance), so the
    outlines are the day master's and a lit shape's gain does not spill onto its darker surroundings (a Gaussian
    does: a halo band inside and outside the outline)."""
    e = 4.0
    gain = np.log((np.asarray(night, np.float32) + e) / (np.asarray(day, np.float32) + e))
    h, w = day_up.shape[:2]
    gain = np.stack([np.asarray(Image.fromarray(gain[..., c]).resize((w, h), Image.BILINEAR)) for c in range(3)], -1)
    guide = np.log(day_up.mean(2) + e)
    gain = np.stack([guided(guide, gain[..., c], r, eps) for c in range(3)], -1)
    return (day_up + e) * np.exp(gain) - e


JOINT_SIGMA_S, JOINT_SIGMA_R, JOINT_TAPS = 1.0, 0.08, 2  # "ratio-joint": header px, log colour, header px each side
JOINT_FLOOR = 1e-9  # "ratio-joint": colour weight added to every tap, so a pixel no header pixel resembles falls back to distance


def joint_ratio_lit(day_up, day, night, sigma_s=JOINT_SIGMA_S, sigma_r=JOINT_SIGMA_R, taps=JOINT_TAPS):
    """ratio_lit with the night/day header gain upsampled by joint bilateral upsampling on the day master (Kopf et al.,
    2007) instead of bilinear and a guided filter: each pixel of day_up takes the gain of the 2 * taps by 2 * taps header
    pixels round it, weighted by distance (Gaussian, sigma_s header px) and by how close each one's day colour is to
    day_up's own colour there (Gaussian on log colour, sigma_r), so a pixel on one side of an outline takes that side's
    light only. A pixel no header pixel resembles (colour weight under JOINT_FLOOR everywhere) falls back to the distance
    weights alone."""
    e = 4.0
    d = np.asarray(day, np.float32)
    gain = np.log((np.asarray(night, np.float32) + e) / (d + e))
    guide_lo = np.log(d + e)
    guide = np.log(np.asarray(day_up, np.float32) + e)
    h, w = guide.shape[:2]
    k = w / d.shape[1]
    ys = (np.arange(h, dtype=np.float32) + 0.5) / k - 0.5
    xs = (np.arange(w, dtype=np.float32) + 0.5) / k - 0.5
    y0, x0 = np.floor(ys).astype(int), np.floor(xs).astype(int)
    num = np.zeros((h, w, 3), np.float32)
    den = np.zeros((h, w, 1), np.float32)
    for dy in range(1 - taps, taps + 1):
        yy = np.clip(y0 + dy, 0, d.shape[0] - 1)
        wy = np.exp(-(ys - yy) ** 2 / (2 * sigma_s ** 2))
        for dx in range(1 - taps, taps + 1):
            xx = np.clip(x0 + dx, 0, d.shape[1] - 1)
            ws = wy[:, None] * np.exp(-(xs - xx) ** 2 / (2 * sigma_s ** 2))[None, :]
            wr = np.exp(-((guide - guide_lo[yy][:, xx]) ** 2).sum(-1) / (2 * sigma_r ** 2))
            wgt = (ws * (wr + JOINT_FLOOR))[..., None]
            num += wgt * gain[yy][:, xx]
            den += wgt
    return (np.asarray(day_up, np.float32) + e) * np.exp(num / den) - e


EDGE_GROW, EDGE_FEATHER = 6, 8  # px at 4x: the figures' region grows by the first and fades out over the second
SHRUNK = 0.8  # a thin part is rebuilt only if the transfer left under this fraction of its lit area
THIN = 12  # px at 3072 wide: a figure no thicker than this (its half-width) is a thin part
CORE = 1  # header px: the gain's inside side is sampled this far in from the day's edge
CORE_PX = 4  # px at 4x: a figure's matte is solid this far in from its edge
EDGE_SIGMAS = (3, 12)  # header px: the gain's fine and coarse smoothing, inside a figure and outside it
FIGURE_BAND, FIGURE_FADE = 36, 12  # px at 1536 wide: figure_correct reaches FIGURE_BAND outside figures and fades over FIGURE_FADE
FIGURE_MOUT, FIGURE_MIN_IN = 3.0, 2.0  # px at 1536 wide: backdrop-extension reach outside and unmix reach inside a figure edge
FIGURE_EXT_SIGMA = 2.0  # px at 1536 wide: Gaussian sigma extending figure and backdrop colours into the edge zone
FIGURE_UNMIX_RES, FIGURE_UNMIX_MIN = 0.5, 60.0  # edge-zone unmix: max residual share of ||F - B|| and min RGB distance


def snap_figures(day, day_up):
    """One snapped bool mask (at 3072 px wide) per figure in brand/figures/<day>.json, or None when no registry exists.
    Each polygon is snapped to the real edge in the day master by outline_parity.snap (the mask outline_parity checks)."""
    reg = BRAND / "figures" / f"{day}.json"
    if not reg.exists():
        return None
    import outline_parity
    h, w = day_up.shape[:2]
    day_3072 = np.asarray(Image.fromarray(day_up.round().clip(0, 255).astype(np.uint8)).resize((3072, round(3072 * h / w)), Image.LANCZOS))
    return [outline_parity.snap(day_3072, f["polygon"], f.get("seeds", ()), f.get("band", outline_parity.BAND))
            for f in json.loads(reg.read_text())["figures"]]


def thin_figure_masks(masks):
    """The snapped figure masks from snap_figures whose half-width is at most THIN px at 3072 wide, or None."""
    if not masks:
        return None
    from scipy.ndimage import distance_transform_edt
    parts = [m for m in masks if distance_transform_edt(m).max() <= THIN]
    return parts or None


def figure_masks(day, day_up):
    """Thin-figure masks (at 3072 px wide) for every figure in brand/figures/<day>.json, or None when the scene has no
    registry or no thin figures."""
    return thin_figure_masks(snap_figures(day, day_up))


def _mask_at_master(union, shape):
    h, w = shape
    if union.shape == (h, w):
        return union.astype(bool)
    return np.asarray(Image.fromarray(union.astype(np.uint8) * 255).resize((w, h), Image.BILINEAR), np.float32) >= 127.5


def shrunk_parts(parts, up, base_up):
    """The union of the thin figures that `up` made smaller: a bright part's lit area (above the midpoint of its own
    range) is under SHRUNK of the day's. A part the transfer kept at the day's size is left as it made it."""
    h, w = base_up.shape[:2]
    keep = np.zeros(parts[0].shape, bool)
    lum = lambda a: np.asarray(Image.fromarray(np.asarray(a, np.float32).mean(2)).resize(keep.shape[::-1], Image.BOX))
    lu, lb = lum(up), lum(base_up)
    from scipy.ndimage import binary_dilation
    for m in parts:
        ring = binary_dilation(m, iterations=6)
        areas = []
        for a in (lb, lu):
            lo, hi = np.percentile(a[ring], (5, 95))
            areas.append(((a > (lo + hi) / 2) & ring).sum())
        if areas[1] < SHRUNK * areas[0]:
            keep |= m
    return keep


def soften_masks(union, day_up):
    from scipy.ndimage import binary_erosion, distance_transform_edt
    big = _mask_at_master(union, day_up.shape[:2])
    t = np.clip((distance_transform_edt(~big) - EDGE_GROW) / EDGE_FEATHER, 0, 1)
    region = 1 - t * t * (3 - 2 * t)
    matte = np.clip(guided(np.log(day_up.mean(2) + 4.0), big.astype(np.float32), 16, 1e-2), 0, 1)
    # the guided matte only reaches 0.7 to 0.8 at a small part's centre, and its gain would be dragged towards the sky's
    matte[binary_erosion(big, iterations=CORE_PX)] = 1
    return matte, region


def _masked_blur(g, wt, sigma):
    from scipy.ndimage import gaussian_filter
    den = gaussian_filter(wt, sigma)
    num = np.stack([gaussian_filter(g[..., c] * wt, sigma) for c in range(3)], -1)
    return num / np.maximum(den, 1e-9)[..., None], den


def figure_gain(base_up, up, matte, e=4.0):
    """The light gain (log, per channel) of `up` over `base_up`, at matte's size: smooth inside the figures and smooth
    outside them, each kept from the other's side. Every gain pixel is the ratio of the same side's mean light in `up`
    to its mean in `base_up` (a margin of 2 header px either side of the day's edge is left out, and the means are
    taken at header size), so the step between the two gains sits on the day's edge. A ratio of means, not a mean of
    ratios: a dark rim in the day would otherwise get a huge gain."""
    from scipy.ndimage import binary_dilation, binary_erosion
    h, w = matte.shape
    hh, hw = round(h / 4), round(w / 4)
    small = lambda a: np.stack([np.asarray(Image.fromarray(np.asarray(a, np.float32)[..., c] + e).resize((hw, hh), Image.BOX)) for c in range(3)], -1)
    day, night = small(base_up), small(up)
    a = np.asarray(Image.fromarray((matte * 255).round().astype(np.uint8)).resize((hw, hh), Image.BOX), np.float32) / 255
    full = a > 0.99
    inside = binary_erosion(full, iterations=CORE)
    inside |= full & ~binary_dilation(inside, iterations=3)  # a part too thin to have a core is sampled whole
    outside = ~binary_dilation(a > 0.01, iterations=2)
    sides = []
    for sel in (inside, outside):
        wt = sel.astype(np.float32)
        parts = [((_masked_blur(night, wt, s)[0] + 1e-6) / (_masked_blur(day, wt, s)[0] + 1e-6), _masked_blur(day, wt, s)[1])
                 for s in EDGE_SIGMAS]
        fine, den = parts[0]
        conf = np.clip(den / 0.05, 0, 1)[..., None]
        sides.append(np.log(conf * fine + (1 - conf) * parts[1][0]))
    up_ = lambda g: np.stack([np.asarray(Image.fromarray(g[..., c]).resize((w, h), Image.BILINEAR)) for c in range(3)], -1)
    g_in, g_out = up_(sides[0]), up_(sides[1])
    return np.log(matte[..., None] * np.exp(g_in) + (1 - matte[..., None]) * np.exp(g_out))


def figure_correction_op(figures, header_rel):
    if not figures:
        return ""
    return (f"; inside the registered figures in {figures['file']} (sha256 {figures['sha256']}) and within "
            f"{FIGURE_BAND} px outside them (at 1536 wide, fading out over {FIGURE_FADE} px), multiplied by a "
            f"per-side log light gain to match {header_rel} that is smooth inside the figures and smooth outside "
            f"them, stepping only at the day master's edges, with corrected backdrop extended across the "
            f"{FIGURE_MOUT:g} px outer margin (sigma {FIGURE_EXT_SIGMA:g} px) and edge-zone pixels "
            f"({FIGURE_MIN_IN:g} px inside to {FIGURE_MOUT:g} px outside) on the day figure-backdrop line "
            f"(residual <= {FIGURE_UNMIX_RES:g}, distance >= {FIGURE_UNMIX_MIN:g}) unmixed by projection "
            f"(nightFigureCorrection in crops.json)")


def _extend_from(img, sel, sigma):
    from scipy.ndimage import gaussian_filter
    den = gaussian_filter(sel, sigma)
    num = np.stack([gaussian_filter(img[..., c] * sel, sigma) for c in range(3)], -1)
    return num / np.maximum(den, 1e-4)[..., None], den


def figure_correct(transfer_up, base_up, header_up, union, band=FIGURE_BAND, fade=FIGURE_FADE, e=4.0):
    """`transfer_up` (relight_transfer's output) corrected to match `header_up` (the night header at 4x) with a
    per-side log light gain that is smooth inside the registered figures (`union`) and smooth outside them, stepping
    only at `base_up`'s edges (soften_masks + figure_gain).

    After the per-side gain:
    - Within FIGURE_MOUT (3 header px) outside the edge, the corrected backdrop is extended from beyond FIGURE_MOUT
      (normalised Gaussian, sigma 2 header px) and blended by the matte to remove transfer glow left inside
      figure_gain's 2 px outside margin.
    - In the edge zone (FIGURE_MIN_IN = 2 header px inside to FIGURE_MOUT = 3 header px outside), where `base_up`
      lies on the line between the extended figure and backdrop day colours (residual <= FIGURE_UNMIX_RES * ||F - B||
      and ||F - B|| >= FIGURE_UNMIX_MIN), pixels are unmixed by projection into the extended night figure and backdrop
      colours so a glass rim's day sky reflection goes with the night sky while off-line highlights stay intact.
    - Blended back to `transfer_up` past `band` header px (fading over `fade` header px)."""
    if not np.any(union):
        return transfer_up
    from scipy.ndimage import distance_transform_edt
    h, w = base_up.shape[:2]
    big = _mask_at_master(union, (h, w))
    matte, _ = soften_masks(big, base_up)
    gain = figure_gain(transfer_up, header_up, matte, e)
    corrected = (transfer_up + e) * np.exp(gain) - e
    k = w / 1536
    dout = distance_transform_edt(~big) / k
    din = distance_transform_edt(big) / k
    sigma = FIGURE_EXT_SIGMA * k
    far = (dout >= FIGURE_MOUT).astype(np.float32)
    Bn, den_out = _extend_from(corrected, far, sigma)
    zone = (dout > 0) & (dout < FIGURE_MOUT) & (den_out > 1e-4)
    m = matte[..., None]
    corrected = np.where(zone[..., None], m * corrected + (1 - m) * Bn, corrected)
    fin = (din >= FIGURE_MIN_IN).astype(np.float32)
    Fd, den_in = _extend_from(base_up, fin, sigma)
    Bd, _ = _extend_from(base_up, far, sigma)
    Fn, _ = _extend_from(corrected, fin, sigma)
    dFB = Fd - Bd
    n2 = (dFB * dFB).sum(-1)
    a = np.clip(((base_up - Bd) * dFB).sum(-1) / np.maximum(n2, 1e-3), 0, 1)
    res = np.linalg.norm(base_up - (Bd + a[..., None] * dFB), axis=-1)
    ok = (n2 >= FIGURE_UNMIX_MIN * FIGURE_UNMIX_MIN) & (res <= FIGURE_UNMIX_RES * np.sqrt(n2))
    ok &= (din < FIGURE_MIN_IN) & (dout < FIGURE_MOUT) & (den_in > 1e-4) & (den_out > 1e-4)
    corrected = np.where(ok[..., None], a[..., None] * Fn + (1 - a[..., None]) * Bn, corrected)
    t = np.clip((dout - band) / fade, 0, 1)
    region = (1 - t * t * (3 - 2 * t))[..., None]
    return corrected * region + transfer_up * (1 - region)


def keep_figure_edges(up, base_up, parts, e=4.0):
    """`up` (the transfer's output, with the night's light sources pasted) with the day master's own edges inside and
    along each thin figure of `parts` (from figure_masks) that `up` shrank: there it is `base_up` (the day master the transfer started from)
    times the light gain of `up` over it, smooth inside the figure and smooth outside it, stepping only at the day's edge.

    The transfer's own light field is smooth over windows of ~190 px at 4x and its contrast match follows the night
    header, so it shrinks a thin bright part (an antenna ball, 3 to 5 px at 3072 px wide) whose night header is softer
    and smaller than the day's."""
    union = shrunk_parts(parts, up, base_up)
    if not union.any():
        return up
    matte, region = soften_masks(union, base_up)
    lit = (base_up + e) * np.exp(figure_gain(base_up, up, matte, e)) - e
    return up * (1 - region[..., None]) + lit * region[..., None]


def smooth_sky(day, size, grad=6):
    """Where the day (header size) is featureless, at `size`, soft: no channel changing faster than `grad` levels a pixel
    after a 1 px blur. A ring round a light shows in open sky; on a lit figure or a prop the day's own shading stays."""
    from scipy.ndimage import gaussian_filter
    a = gaussian_filter(np.asarray(day.convert("RGB"), np.float32), (1, 1, 0))
    g = np.maximum(np.abs(np.diff(a, axis=0, append=a[-1:])), np.abs(np.diff(a, axis=1, append=a[:, -1:]))).max(2)
    s = gaussian_filter((g < grad).astype(np.float32), 2)
    return np.asarray(Image.fromarray((s * 255).astype(np.uint8)).resize(size, Image.BILINEAR), np.float32) / 255


def light_falloff(up, header_up, mask, radius, sigma, where=1.0):
    """The transfer around night lights, given the night header's own broad light so it cannot undershoot.

    A light far brighter than its surroundings defeats the transfer's windowed contrast match: just outside it the
    output dips below the night header's glow and further out it bumps above it, so a feathered mask alone leaves a
    dark ring (2026-11-18: ourostack's moon, 9 levels below the glow 48-72 px out at 3072). Within `radius` px of the
    mask (one transfer window) the log light coarser than `sigma` px is the night header's, fading to the transfer's own
    by 3 `radius`, and only `where` (the day's featureless sky); finer detail stays the transfer's, so the day's shapes
    are kept."""
    from scipy.ndimage import distance_transform_edt, gaussian_filter
    d = distance_transform_edt(mask < 0.5)
    t = np.clip((d - radius) / (2 * radius), 0, 1)
    w = ((1 - t * t * (3 - 2 * t)) * where)[..., None]
    lu, lh = np.log(up + 1), np.log(header_up + 1)
    corr = np.stack([gaussian_filter(lh[..., c], sigma) - gaussian_filter(lu[..., c], sigma) for c in range(3)], -1)
    return np.exp(lu + w * corr) - 1


def night_lights(scene, day, header, header_up, up, day_up, day_im, by_file, reuse, scratch):
    """`up` with the night's own light under the day's "nightLights" mask in crops.json, for a night built from its
    day's master (nightFromDay) or its flattened copy (nightFromFlatDay): (up, mask file, mask bytes, mode), or `up` and
    three Nones when the day sets no mask. `day_up` is the 4x the transfer started from (float array), `day_im` the day
    header and `header_up` the night header's Lanczos 4x."""
    lights_rel = CROPS[day].get("nightLights")
    if not lights_rel:
        return up, None, None, None
    # small night-only light sources (lit lamps, glowing eyes) are below the transfer's window, so inside this
    # mask the night master takes the night header itself (Lanczos 4x), feathered; nothing else does
    header_rel = f"headers/{scene}.webp"
    if not (BRAND / lights_rel).exists():
        sys.exit(f"{scene}: crops.json names {lights_rel} as {day}'s night lights, but brand/{lights_rel} is missing")
    lights_bytes = (BRAND / lights_rel).read_bytes()
    if by_file.get(lights_rel, {}).get("sha256") != sha(lights_bytes):
        sys.exit(f"{scene}: brand/{lights_rel} has no matching provenance.json entry")
    mask = Image.open(io.BytesIO(lights_bytes)).convert("L")
    if mask.size != header.size:
        sys.exit(f"{scene}: {lights_rel} is {mask.size}, not the header's {header.size}")
    from scipy.ndimage import gaussian_filter
    m = gaussian_filter(np.asarray(mask.resize(up.size, Image.LANCZOS), np.float32) / 255, 4)[..., None]
    lights_mode = CROPS[day].get("nightLightsMode", "header")
    if lights_mode in ("ratio", "ratio-joint"):
        if day_im.size != header.size:
            sys.exit(f"{scene}: headers/{day}.webp is {day_im.size}, not the night header's {header.size}")
        lit = (joint_ratio_lit if lights_mode == "ratio-joint" else ratio_lit)(day_up, day_im, header)
    else:
        lit = header_up
        if (BRAND / "figures" / f"{day}.json").exists():
            # a scene with a figure registry gets the night header's own light sources from Real-ESRGAN too,
            # not a smooth Lanczos 4x, so a lit edge is as sharp as the day's
            lit = np.asarray(Image.open(reuse / f"{scene}-header.png").convert("RGB") if reuse and (reuse / f"{scene}-header.png").exists()
                             else esrgan(header, scratch), np.float32)
            if lit.shape[:2] != (up.height, up.width):
                sys.exit(f"{scene}: Real-ESRGAN gave {lit.shape[1]}x{lit.shape[0]} for {header_rel}, not 4x")
    k = up.width / 1536
    around = light_falloff(np.asarray(up, np.float32), header_up, m[..., 0], RADIUS * k, FALLOFF_SIGMA * k,
                           smooth_sky(day_im, up.size))
    up = Image.fromarray((around * (1 - m) + lit * m).round().clip(0, 255).astype(np.uint8))
    return up, lights_rel, lights_bytes, lights_mode


def lights_operation(lights_rel, lights_mode, day_rel, day_up_rel):
    """The night-light step's words for a master's provenance "operation", or "" without a mask."""
    if not lights_rel:
        return ""
    return ((f"; inside the night-light mask {lights_rel} (lit shapes) it is the day's 4x master {day_up_rel} "
             f"times the night header's per-channel gain over {day_rel}, upsampled and smoothed by a guided filter "
             f"on the day master's log luminance ({2 * RATIO_RADIUS + 1} px windows at 4x), so lit outlines are "
             f"the day master's (nightLightsMode ratio)"
             if lights_mode == "ratio" else
             f"; inside the night-light mask {lights_rel} (lit shapes) it is the day's 4x master {day_up_rel} "
             f"times the night header's per-channel gain over {day_rel}, upsampled by joint bilateral upsampling on "
             f"the day master (each pixel takes the gain of the {2 * JOINT_TAPS}x{2 * JOINT_TAPS} header pixels round it, "
             f"weighted by distance, sigma {JOINT_SIGMA_S:g} header px, and by how close each one's day colour is to "
             f"the day master's own there, sigma {JOINT_SIGMA_R:g} in log colour), so lit outlines are the day "
             f"master's with no band of the other side's light along them (nightLightsMode ratio-joint)"
             if lights_mode == "ratio-joint" else
             f"; inside the night-light mask {lights_rel} (lit lamps, glowing eyes) it is the night header itself, "
             f"Lanczos 4x")
            + f"; within {RADIUS} px (at 1536 wide) of that mask, fading out by {3 * RADIUS} px, its log light "
              f"coarser than {FALLOFF_SIGMA} px is the night header's wherever the day is featureless (light_falloff), "
              f"so the switch at the mask's edge leaves no ring in the sky")


def night_from_day(scene):
    """The day twin of a night scene built from its day's master, or None."""
    day = scene.removesuffix("-dark")
    if day != scene and CROPS.get(day, {}).get("nightFromDay"):
        return day
    return None


def night_from_flat_day(scene):
    """(day, flat file under brand/) for a night built from its day's flattened copy, or None."""
    day = scene.removesuffix("-dark")
    flat = CROPS.get(day, {}).get("nightFromFlatDay") if day != scene else None
    return (day, flat) if flat else None


def is_built_night(scene):
    return night_from_day(scene) is not None or night_from_flat_day(scene) is not None


def main():
    global TTA
    TTA = False
    args = sys.argv[1:]
    reuse, masters, scenes = None, {}, []
    while args:
        a = args.pop(0)
        if a == "--reuse":
            reuse = Path(args.pop(0))
        elif a == "--tta":
            TTA = True
        elif a == "--master":
            name, spec = args.pop(0).split("=", 1)
            path, top = spec.rsplit("@", 1)
            masters[name] = (Path(path), int(top))
        else:
            scenes.append(a)
    scenes = scenes or sorted(k for k in CROPS if not k.startswith("_"))
    for day in [s for s in scenes if CROPS.get(s, {}).get("nightFromDay") or CROPS.get(s, {}).get("nightFromFlatDay")]:
        night = f"{day}-dark"
        if (BRAND / f"headers/{night}.webp").exists() and night not in scenes:
            scenes.append(night)
    for day in [s for s in scenes if CROPS.get(s, {}).get("nightFromDay") and CROPS[s].get("nightFromFlatDay")]:
        sys.exit(f"{day}: crops.json sets both nightFromDay and nightFromFlatDay; a night is built one way")
    for day in sorted({s.removesuffix("-dark") for s in scenes if "nightLightsMode" in CROPS.get(s.removesuffix("-dark"), {})}):
        if CROPS[day]["nightLightsMode"] not in LIGHTS_MODES:
            sys.exit(f"{day}: crops.json nightLightsMode is {CROPS[day]['nightLightsMode']!r}; use one of {', '.join(LIGHTS_MODES)}")
        if not CROPS[day].get("nightLights"):
            sys.exit(f"{day}: crops.json sets nightLightsMode without nightLights")
    for scene in [s for s in scenes if "esrganMix" in CROPS.get(s, {})]:
        val = CROPS[scene]["esrganMix"]
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not MIX_MIN <= val <= 1:
            sys.exit(f"{scene}: crops.json esrganMix is {val!r}; use a number from {MIX_MIN} to 1")
    for day in sorted({s.removesuffix("-dark") for s in scenes if "nightFigureCorrection" in CROPS.get(s.removesuffix("-dark"), {})}):
        val = CROPS[day]["nightFigureCorrection"]
        if not isinstance(val, bool):
            sys.exit(f"{day}: crops.json nightFigureCorrection is {val!r}; use true or false")
        if val and not (CROPS[day].get("nightFromDay") or CROPS[day].get("nightFromFlatDay")):
            sys.exit(f"{day}: crops.json sets nightFigureCorrection without nightFromDay or nightFromFlatDay")
        if val and f"{day}-dark" in scenes:
            reg_rel = f"figures/{day}.json"
            if not (BRAND / reg_rel).exists():
                sys.exit(f"{day}-dark: crops.json sets nightFigureCorrection for {day}, but brand/{reg_rel} is missing")
            try:
                reg_data = json.loads((BRAND / reg_rel).read_text())
            except json.JSONDecodeError as err:
                sys.exit(f"{day}-dark: brand/{reg_rel} is not valid JSON: {err}")
            if not isinstance(reg_data, dict) or not reg_data.get("figures"):
                sys.exit(f"{day}-dark: crops.json sets nightFigureCorrection for {day}, but brand/{reg_rel} has no figures")
    scenes.sort(key=is_built_night)
    prov = json.loads(PROVENANCE.read_text())
    by_file = {e["file"]: e for e in prov}
    scratch = ROOT / ".upscale-scratch"
    for scene in scenes:
        header_rel = f"headers/{scene}.webp"
        header_bytes = (BRAND / header_rel).read_bytes()
        header = Image.open(io.BytesIO(header_bytes)).convert("RGB")
        source = {"file": header_rel, "sha256": sha(header_bytes)}
        also = lights_rel = None
        figures = None
        day = night_from_day(scene)
        flat = night_from_flat_day(scene)
        if flat:
            if scene in masters:
                sys.exit(f"{scene}: built from its day's flattened copy (nightFromFlatDay in crops.json); --master does not apply")
            day, flat_rel = flat
            if not (BRAND / flat_rel).exists():
                sys.exit(f"{scene}: crops.json names {flat_rel} as {day}'s flattened copy, but brand/{flat_rel} is missing")
            flat_bytes = (BRAND / flat_rel).read_bytes()
            if by_file.get(flat_rel, {}).get("sha256") != sha(flat_bytes):
                sys.exit(f"{scene}: brand/{flat_rel} has no matching provenance.json entry; record the flattened day (its source and how its sun pattern was removed) first")
            flat_im = Image.open(io.BytesIO(flat_bytes)).convert("RGB")
            if flat_im.size != header.size:
                sys.exit(f"{scene}: {flat_rel} is {flat_im.size}, not the header's {header.size}")
            flat_up = (Image.open(reuse / f"{scene}-flat.png").convert("RGB") if reuse and (reuse / f"{scene}-flat.png").exists()
                       else esrgan(flat_im, scratch))
            if flat_up.size != (flat_im.width * 4, flat_im.height * 4):
                sys.exit(f"{scene}: Real-ESRGAN gave {flat_up.size}, not 4x {flat_rel}")
            flat_score = luma_ssim(flat_im, flat_up.resize(flat_im.size, Image.LANCZOS))
            if flat_score < FLOOR:
                sys.exit(f"{scene}: the 4x of {flat_rel} has SSIM {flat_score:.4f} against it, under {FLOOR}")
            # where the flat day IS the day (every prop, figure and object kept unflattened), use the day's own 4x master,
            # so the night shares the day's exact upscaled detail there; Real-ESRGAN's 4x of the flat day fills only the
            # pixels whose sun pattern was removed
            day_rel, day_up_rel = f"headers/{day}.webp", f"upscaled/{day}.webp"
            day_bytes = (BRAND / day_rel).read_bytes()
            if by_file.get(day_up_rel, {}).get("derivedFrom", {}).get("sha256") != sha(day_bytes):
                sys.exit(f"{scene}: {day_up_rel} was not made from the current {day_rel}; run python3 brand/tools/upscale.py {day} first")
            day_up_bytes = (BRAND / day_up_rel).read_bytes()
            if sha(day_up_bytes) != by_file[day_up_rel]["sha256"]:
                sys.exit(f"{scene}: {day_up_rel} differs from its provenance entry; run python3 brand/tools/upscale.py {day} first")
            day_im = Image.open(io.BytesIO(day_bytes)).convert("RGB")
            from scipy.ndimage import binary_dilation, gaussian_filter
            changed = np.abs(np.asarray(flat_im, np.int16) - np.asarray(day_im, np.int16)).max(2) > 6
            changed = binary_dilation(changed, iterations=2).astype(np.float32)
            cm = gaussian_filter(np.asarray(Image.fromarray((changed * 255).astype(np.uint8)).resize(flat_up.size, Image.LANCZOS), np.float32) / 255, 3)[..., None]
            day_up = np.asarray(Image.open(io.BytesIO(day_up_bytes)).convert("RGB"), np.float32)
            base = Image.fromarray((day_up * (1 - cm) + np.asarray(flat_up, np.float32) * cm).round().clip(0, 255).astype(np.uint8))
            base_arr = np.asarray(base, np.float32)
            up = transfer(base, header)
            all_masks = snap_figures(day, base_arr)
            fm = thin_figure_masks(all_masks)
            fig_corr = bool(CROPS[day].get("nightFigureCorrection"))
            lights_rel = CROPS[day].get("nightLights")
            header_up = np.asarray(header.resize(up.size, Image.LANCZOS), np.float32) if (fig_corr or lights_rel) else None
            if fig_corr:
                reg_rel = f"figures/{day}.json"
                figures = {"file": reg_rel, "sha256": sha((BRAND / reg_rel).read_bytes())}
                up = Image.fromarray(figure_correct(np.asarray(up, np.float32), base_arr, header_up, np.logical_or.reduce(all_masks))
                                     .round().clip(0, 255).astype(np.uint8))
            up, lights_rel, lights_bytes, lights_mode = night_lights(scene, day, header, header_up, up, day_up, day_im, by_file, reuse, scratch)
            if fm is not None:
                up = Image.fromarray(keep_figure_edges(np.asarray(up, np.float32), base_arr, fm)
                                     .round().clip(0, 255).astype(np.uint8))
            origin = None
            also = {"file": flat_rel, "sha256": sha(flat_bytes)}
            r = max(1, round(RADIUS * flat_up.width / 1536))
            fig_corr_op = figure_correction_op(figures, header_rel)
            op = (f"the day's 4x master {day_up_rel} (sha256 {sha(day_up_bytes)}) wherever the flattened copy {flat_rel} "
                  f"(sha256 {also['sha256']}) equals the day ({100 * (1 - changed.mean()):.1f}% of the header), and "
                  f"{esrgan_desc()}'s 4x of {flat_rel} (SSIM {flat_score:.4f} against it) where "
                  f"its sun pattern was removed, given the light and colour of "
                  f"{header_rel} (sha256 {source['sha256']}) by brand/tools/relight_transfer.py (local mean and "
                  f"contrast of log colour in {2 * r + 1} px windows, radius {RADIUS} at 1536 px wide); every shape "
                  f"is the day master's or the flat day's, so each night size has the day's structure without its sun pattern "
                  f"(nightFromFlatDay in crops.json){fig_corr_op}"
                  + lights_operation(lights_rel, lights_mode, day_rel, day_up_rel))
        elif day:
            if scene in masters:
                sys.exit(f"{scene}: built from the day's master (nightFromDay in crops.json); --master does not apply")
            day_rel, day_up_rel = f"headers/{day}.webp", f"upscaled/{day}.webp"
            day_sha = sha((BRAND / day_rel).read_bytes())
            if by_file.get(day_up_rel, {}).get("derivedFrom", {}).get("sha256") != day_sha:
                sys.exit(f"{scene}: {day_up_rel} was not made from the current {day_rel}; run python3 brand/tools/upscale.py {day} first")
            day_up_bytes = (BRAND / day_up_rel).read_bytes()
            if sha(day_up_bytes) != by_file[day_up_rel]["sha256"]:
                sys.exit(f"{scene}: {day_up_rel} differs from its provenance entry; run python3 brand/tools/upscale.py {day} first")
            day_up = Image.open(io.BytesIO(day_up_bytes)).convert("RGB")
            day_arr = np.asarray(day_up, np.float32)
            up = transfer(day_up, header)
            all_masks = snap_figures(day, day_arr)
            fm = thin_figure_masks(all_masks)
            fig_corr = bool(CROPS[day].get("nightFigureCorrection"))
            header_up = np.asarray(header.resize(up.size, Image.LANCZOS), np.float32) if (fig_corr or CROPS[day].get("nightLights")) else None
            if fig_corr:
                reg_rel = f"figures/{day}.json"
                figures = {"file": reg_rel, "sha256": sha((BRAND / reg_rel).read_bytes())}
                up = Image.fromarray(figure_correct(np.asarray(up, np.float32), day_arr, header_up, np.logical_or.reduce(all_masks))
                                     .round().clip(0, 255).astype(np.uint8))
            up, lights_rel, lights_bytes, lights_mode = night_lights(scene, day, header, header_up, up, day_arr,
                                                                     Image.open(BRAND / day_rel).convert("RGB"), by_file, reuse, scratch)
            if fm is not None:
                up = Image.fromarray(keep_figure_edges(np.asarray(up, np.float32), day_arr, fm).round().clip(0, 255).astype(np.uint8))
            origin = None
            also = {"file": day_up_rel, "sha256": sha(day_up_bytes)}
            r = max(1, round(RADIUS * day_up.width / 1536))
            fig_corr_op = figure_correction_op(figures, header_rel)
            op = (f"the day's 4x master {day_up_rel} (sha256 {also['sha256']}) given the light and colour of "
                  f"{header_rel} (sha256 {source['sha256']}) by brand/tools/relight_transfer.py (local mean and "
                  f"contrast of log colour in {2 * r + 1} px windows, radius {RADIUS} at 1536 px wide); every shape "
                  f"is the day master's, so each night size has the day's exact structure (nightFromDay in crops.json){fig_corr_op}"
                  + lights_operation(lights_rel, lights_mode, day_rel, day_up_rel))
        elif scene in masters:
            path, top = masters[scene]
            master_bytes = path.read_bytes()
            master = Image.open(io.BytesIO(master_bytes)).convert("RGB")
            box = (0, top, header.width, top + header.height)
            gen = by_file[header_rel].get("generation", [{}])[0]
            if gen.get("master_sha256") and gen["master_sha256"] != sha(master_bytes):
                sys.exit(f"{scene}: {path} is not the master provenance.json names for {header_rel}")
            up_full = Image.open(reuse / f"{scene}-master-4x.png").convert("RGB") if reuse and (reuse / f"{scene}-master-4x.png").exists() else esrgan(master, scratch)
            if up_full.size != (master.width * 4, master.height * 4):
                sys.exit(f"{scene}: Real-ESRGAN gave {up_full.size}, not 4x the master")
            mix = esrgan_mix(scene)
            up = mix_with_lanczos(up_full, master, mix).crop(tuple(v * 4 for v in box))
            origin = {"master": gen.get("master", path.stem), "master_sha256": sha(master_bytes), "crop": list(box)}
            op = (f"upscaled 4x with {esrgan_desc()} from the lossless "
                  f"{master.width}x{master.height} master {origin['master']} (sha256 {origin['master_sha256']})"
                  f"{mix_operation(mix)}, then cut to the header's box {list(box)} at 4x {[v * 4 for v in box]}")
        else:
            up = Image.open(reuse / f"{scene}.png").convert("RGB") if reuse else esrgan(header, scratch)
            mix = esrgan_mix(scene)
            if up.size == (header.width * 4, header.height * 4):
                up = mix_with_lanczos(up, header, mix)
            origin = None
            op = (f"upscaled 4x with {esrgan_desc()} from {header_rel} "
                  f"(sha256 {source['sha256']}){mix_operation(mix)}; the header is the best source kept, its lossless master is not")
        if up.size != (header.width * 4, header.height * 4):
            sys.exit(f"{scene}: upscale is {up.size}, not 4x the header {header.size}")
        score = luma_ssim(header, up.resize(header.size, Image.LANCZOS))
        if score < FLOOR:
            sys.exit(f"{scene}: SSIM {score:.4f} against {header_rel} is under {FLOOR}; not the same picture")
        data = encode_master(scene, up)
        rel = f"upscaled/{scene}.webp"
        (BRAND / rel).parent.mkdir(parents=True, exist_ok=True)
        (BRAND / rel).write_bytes(data)
        entry = {"file": rel, "derivedFrom": source}
        if origin:
            entry["derivedFrom"] = {**source, **origin}
        if also:
            entry["alsoFrom"] = also
        if figures:
            entry["figuresFrom"] = figures
        if not (flat or day) and esrgan_mix(scene) < 1:
            entry["esrganMix"] = esrgan_mix(scene)
        if lights_rel:
            entry["lightsFrom"] = {"file": lights_rel, "sha256": sha(lights_bytes)}
            if lights_mode != "header":
                entry["lightsFrom"]["mode"] = lights_mode
        entry.update({
            "use": "4x master for site heroes wider than the 1536 px header",
            "operation": op,
            "checked": (f"Lanczos-downsized to {header.width}x{header.height}, it matches {header_rel} with a luma "
                        f"SSIM (Gaussian, sigma 1.5) of {score:.4f} (floor {FLOOR}); same crop, subject and aspect"),
            "upscaled": date.today().isoformat(),
            "encoder": master_encoder(scene),
            "approval": FLAT_NIGHT_APPROVAL if flat else NIGHT_APPROVAL if also else UPSCALE_APPROVAL,
            "width": up.width, "height": up.height, "bytes": len(data), "sha256": sha(data),
        })
        by_file[rel] = entry
        print(f"{scene}: {up.width}x{up.height}, SSIM {score:.4f}, {len(data) / 1e6:.2f} MB")
    PROVENANCE.write_text(json.dumps(list(by_file.values()), indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
