"""Build the two head-sensor tiles from a workcell capture and its original RGB atlas.

Use the simulation project's Python environment. Pass the task's index.html, its
capture directory, its original views.mp4 from catalog commit 56ced54, and the
destination MP4. For GF-02 pass the extracted out/jig_inspection/v3 directory.
"""
import argparse
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

import cv2
import imageio_ffmpeg as video
import numpy as np

spec = spec_from_file_location("sort_atlas", Path(__file__).with_name("build-sort-atlas.py"))
pilot = module_from_spec(spec)
spec.loader.exec_module(pilot)


def read_page(page):
    html = page.read_text()
    profile = json.loads(re.search(r'<script id="sensor-profile" type="application/json">(.*?)</script>', html)[1])
    data = json.JSONDecoder().raw_decode(html[html.index("const data=") + len("const data="):])[0]
    rects = {v["key"]: v["rect"] for v in data["views"]}
    if rects["depth"] != [960, 720, 480, 360] or rects["seg"] != [1440, 720, 480, 360]:
        raise ValueError("Unsupported sensor tile layout")
    return profile, data


def read_capture(root, jig):
    if jig:
        folder = root / "recording"
        geo = json.loads((folder / "object_ids.json").read_text())
        chunks = sorted((folder / "head_raw").glob("*.npz"))
        return folder / "head.mp4", geo, [(p, int(p.stem), None) for p in chunks], root / "motion/replay.npz"
    folder = root / "sensors/head_data"
    meta = json.loads((folder / "index.json").read_text())
    head_rgb = root / "presentation/head.mp4"
    provenance = root / "presentation/render.json"
    manifest = json.loads((provenance if provenance.exists() else root / "manifest.json").read_text())
    for field in ("scene_sha256", "replay_sha256"):
        if manifest[field] != meta[field]:
            raise ValueError(f"Camera recording mismatch: {field}")
    if provenance.exists() and manifest["videos"]["head"] != sha256(head_rgb.read_bytes()).hexdigest():
        raise ValueError("Calibrated head RGB checksum mismatch")
    chunks = [(folder / c["file"], c["start"], c["end"]) for c in meta["chunks"]]
    return head_rgb, meta["geometry"], chunks, root / "episode.npz"


def labels_for(geometry, classes):
    lut = np.zeros(max(g["id"] for g in geometry) + 2, np.uint8)
    for label, item in enumerate(classes, 1):
        ids = [g["id"] for g in geometry if re.fullmatch(item["pattern"], g.get(item["field"]) or "")]
        if not ids or np.any(lut[ids]):
            raise ValueError(f'Missing or overlapping geometry: {item["name"]}')
        lut[ids] = label
    return lut


def check_video(file, count, fps):
    frames, seconds = video.count_frames_and_secs(str(file))
    if frames != count or abs(seconds - count / fps) > .02:
        raise ValueError(f"Frame count or timebase mismatch in {file}")


def build(page, root, atlas, destination):
    profile, data = read_page(page)
    jig = profile["source"] == "optical-mm"
    head, geometry, chunks, episode = read_capture(root, jig)
    fps, count = data["fps"], data["frames"]
    with np.load(episode) as ep:
        times = ep["timestamps"]
    np.testing.assert_allclose(times, np.arange(count) / fps, atol=1e-5, rtol=0)
    for file in (head, atlas):
        check_video(file, count, fps)
    classes = profile["classes"]
    lut = labels_for(geometry, classes)
    colors = [(c["name"], tuple(bytes.fromhex(c["color"]))) for c in classes]
    knots = np.array(profile["rangeCm"]) * 10  # integer millimetres
    if len(knots) != 4 or not np.all(np.diff(knots) > 0):
        raise ValueError("Invalid display ranges")
    depth_lut = np.interp(np.arange(knots[-1] + 1), knots, pilot.DEPTH_CODES).round().astype(np.uint8)
    reader = video.read_frames(str(head), pix_fmt="rgb24")
    if tuple(next(reader)["size"]) != (640, 480):
        raise ValueError("Native head camera size mismatch")
    with TemporaryDirectory(dir=destination.parent) as tmp:
        output = Path(tmp) / "views.mp4"
        cmd = [video.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-i", str(atlas),
               "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "960x360", "-r", str(fps), "-i", "pipe:0",
               "-filter_complex", "[0:v]scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p[base];"
               "[1:v]scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p[head];"
               "[base][head]overlay=960:720:shortest=1[out]", "-map", "[out]",
               "-an", "-c:v", "libx264", "-threads", "4", "-preset", "veryfast", "-crf", "17",
               "-level:v", "4.2", "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709", "-g", str(fps), "-movflags", "+faststart", str(output)]
        seen = 0
        visible = np.zeros(len(classes) + 1, np.int64)
        with subprocess.Popen(cmd, stdin=subprocess.PIPE) as proc:
            try:
                for file, start, end in chunks:
                    with np.load(file) as raw:
                        depths = raw["depth_mm" if jig else "depth_m"]
                        ids = raw["object_id" if jig else "geom_id"]
                        if jig:
                            if int(raw["frame0"]) != start:
                                raise ValueError(f"Wrong frame in {file}")
                        else:
                            np.testing.assert_array_equal(times[start:end], raw["timestamps"])
                        if seen != start or (end is not None and start + len(ids) != end):
                            raise ValueError(f"Discontinuous capture at {file}")
                        if depths.shape != ids.shape or ids.shape[1:] != (480, 640):
                            raise ValueError(f"Unaligned sensor shapes in {file}")
                        if ids.min() < -1 or ids.max() >= len(lut) - 1:
                            raise ValueError(f"Undeclared object ID in {file}")
                        for z, objects in zip(depths, ids):
                            rgb = np.frombuffer(next(reader), np.uint8).reshape(480, 640, 3)
                            labels = lut[objects]
                            visible += np.bincount(labels[::4, ::4].ravel(), minlength=len(visible)) > 0
                            overlay = pilot.segmentation_view(rgb, labels, colors)
                            valid = np.isfinite(z) & (z > 0)
                            mm = z if jig else np.rint(np.where(valid, z, 0) * 1000)
                            grey = depth_lut[np.clip(mm, 0, knots[-1]).astype(np.int32)]
                            grey[~valid] = 0
                            depth = cv2.cvtColor(cv2.resize(grey, (480, 360), interpolation=cv2.INTER_NEAREST),
                                                  cv2.COLOR_GRAY2RGB)
                            seg = cv2.resize(overlay, (480, 360), interpolation=cv2.INTER_AREA)
                            proc.stdin.write(np.hstack((depth, seg)).tobytes())
                            seen += 1
            finally:
                reader.close()
                proc.stdin.close()
        if seen != count or proc.returncode or not np.all(visible[1:]):
            raise ValueError(f"Incomplete capture: {seen} frames, visibility {visible}")
        check_video(output, count, fps)
        output.replace(destination)
        print(page.parent.name, seen, "frames; frames with visible classes:", visible[1:].tolist(), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("page", "capture", "original_atlas", "destination"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    build(args.page, args.capture, args.original_atlas, args.destination)
