"""Repack the S-Tech v4 capture into the six views used by four-way-sort."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import cv2
import imageio_ffmpeg
import numpy as np


# RGB overlay classes. ID 0 is background, 1 is both grippers, 2–5 are loose parts.
CLASSES = [
    ("grippers", (42, 203, 219)),
    ("p0_bolt", (255, 166, 43)),
    ("p1_nut", (204, 112, 255)),
    ("p2_bracket", (76, 223, 122)),
    ("p3_connector", (255, 92, 120)),
]


def class_lookup(geometry):
    lut = np.zeros(max(g["id"] for g in geometry) + 2, np.uint8)
    for label, (name, _) in enumerate(CLASSES, 1):
        ids = [g["id"] for g in geometry if
               (g["body"].startswith(("openarm_left_ee_", "openarm_right_ee_")) if label == 1 else g["body"] == name)]
        if not ids:
            raise ValueError(f"Missing geometry for {name}")
        lut[ids] = label
    return lut  # The final entry also handles background ID -1.


def segmentation_view(rgb, labels, classes=CLASSES):
    view = cv2.convertScaleAbs(rgb, alpha=0.44)
    for label, (_, color) in enumerate(classes, 1):
        mask = cv2.inRange(labels, label, label)
        x, y, w, h = cv2.boundingRect(mask)
        if w == 0:
            continue  # Fully occluded geometry has no visible outline.
        roi = np.s_[y:y+h, x:x+w]
        patch = rgb[roi]
        tint = cv2.addWeighted(patch, 0.49, np.full_like(patch, color), 0.51, 0)
        cv2.copyTo(tint, mask[roi], view[roi])
        contours, _ = cv2.findContours(mask[roi], cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE, offset=(x,y))
        cv2.drawContours(view, contours, -1, color, 1, cv2.LINE_AA)
        if label > 1:
            # Give small parts a visible marker even at the size of a phone panel.
            p, q = (x-4, y-4), (x+w+3, y+h+3)
            cv2.rectangle(view, p, q, (29, 36, 38), 3, cv2.LINE_AA)
            cv2.rectangle(view, p, q, color, 2, cv2.LINE_AA)
    return view


# Allocate most preview codes to the work surface so a thin bracket survives
# 8-bit web encoding. Code 0 means missing. The player converts these knots
# back to distance before displaying either of its two linear grayscale windows.
DEPTH_METRES = [0.30, 0.77, 0.85, 1.65]
DEPTH_CODES = [254, 219, 36, 1]
DEPTH_LUT = np.interp(np.arange(16501) / 10000, DEPTH_METRES, DEPTH_CODES).round().astype(np.uint8)


def depth_view(metres):
    valid = np.isfinite(metres) & (metres > 0)
    samples = np.where(valid, metres, 0).clip(0, DEPTH_METRES[-1])
    grey = DEPTH_LUT[np.rint(samples * 10000).astype(np.int32)]
    grey[~valid] = 0
    return cv2.cvtColor(grey, cv2.COLOR_GRAY2RGB)


def build(capture, destination):
    head = capture / "head_data"
    meta = json.loads((head / "index.json").read_text())
    render = json.loads((capture / "blender_rgb/render.json").read_text())
    if meta["replay_sha256"] != render["replay_sha256"] or meta["scene_sha256"] != render["scene_sha256"]:
        raise ValueError("Head masks and rendered cameras use different recordings")
    legacy = capture / "viewer/views.mp4"
    # The isolated side-view pose is tile 8 in this frozen, original v4 release.
    if sha256(legacy.read_bytes()).hexdigest() != "1dbe3695490193bfb8fe8a9269542f7593952ff9d216aff6255e040c652ef87f":
        raise ValueError("Unexpected layout of the original v4 pose recording")
    fps, frames = meta["fps"], meta["frames"]
    width, height = meta["size"]
    with np.load(capture / "episode.npz") as episode:
        times = episode["timestamps"]
    if frames != len(times) or (width, height) != (640, 480):
        raise ValueError("Unexpected episode timestamps or camera dimensions")
    lut = class_lookup(meta["geometry"])
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    sources = [capture / "blender_rgb" / (s + ".mp4") for s in ("head", "wrist_left", "wrist_right")]
    sources.append(legacy)
    head_video = sources[0]
    if sha256(head_video.read_bytes()).hexdigest() != render["video_sha256"]["head"]:
        raise ValueError("Head RGB does not match the calibrated rendering")
    inputs = []
    for src in sources:
        count, duration = imageio_ffmpeg.count_frames_and_secs(str(src))
        if count != frames or abs(duration - frames / fps) > 0.02:
            raise ValueError(f"Camera timing mismatch in {src.name}")
        inputs.extend(["-i", str(src)])
    filters = [f"[{i}:v]scale=640:480,setsar=1[c{i}]" for i in range(3)]
    filters += ["[3:v]crop=480:360:0:720,scale=640:480,setsar=1[pose]",
                "[4:v]split=2[d][s]", "[d]crop=640:480:0:0,setsar=1[depth]",
                "[s]crop=640:480:640:0,setsar=1[overlay]",
                "[c0][c1][c2][depth][overlay][pose]xstack=inputs=6:layout=0_0|640_0|1280_0|0_480|640_480|1280_480[out]"]
    with TemporaryDirectory(dir=destination.parent) as tmp:
        output = Path(tmp) / "views.mp4"
        args = [ffmpeg, "-hide_banner", "-loglevel", "error", *inputs, "-f", "rawvideo",
                "-pix_fmt", "rgb24", "-s", f"{2*width}x{height}", "-r", str(fps), "-i", "pipe:0",
                "-filter_complex", ";".join(filters), "-map", "[out]", "-an", "-c:v", "libx264",
                "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-level:v", "4.2",
                "-g", str(fps), "-movflags", "+faststart", str(output)]
        reader = imageio_ffmpeg.read_frames(str(head_video), pix_fmt="rgb24")
        if tuple(next(reader)["size"]) != (width, height):
            reader.close()
            raise ValueError("Head RGB and masks have different dimensions")
        seen = 0
        with subprocess.Popen(args, stdin=subprocess.PIPE) as proc:
            try:
                for chunk in meta["chunks"]:
                    with np.load(head / chunk["file"]) as raw:
                        start, end = chunk["start"], chunk["end"]
                        np.testing.assert_array_equal(times[start:end], raw["timestamps"])
                        masks = raw["geom_id"]
                        depths = raw["depth_m"]
                        if seen != start or len(masks) != end - start or masks.shape != depths.shape:
                            raise ValueError("Discontinuous depth or mask sequence")
                        for ids, metres in zip(masks, depths):
                            rgb = np.frombuffer(next(reader), np.uint8).reshape(height,width,3)
                            overlay = segmentation_view(rgb, lut[ids])
                            depth = depth_view(metres)
                            proc.stdin.write(np.concatenate((depth, overlay), axis=1).tobytes())
                            seen += 1
            finally:
                reader.close()
                proc.stdin.close()
        if proc.returncode or seen != frames or imageio_ffmpeg.count_frames_and_secs(str(output))[0] != frames:
            raise ValueError("Incomplete camera atlas")
        output.replace(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path, help="Original out/estech_demo/v4 capture")
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    build(args.capture, args.destination)
