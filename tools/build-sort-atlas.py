"""Repack the S-Tech v4 capture into the six views used by four-way-sort."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import imageio_ffmpeg
import numpy as np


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
        active = episode["active_part"]
        times = episode["timestamps"]
    parts = list(dict.fromkeys(p for p in active if p))
    if len(parts) != 4 or frames != len(active):
        raise ValueError("Expected the four recorded subtasks")
    # Lead-in belongs to the first subtask and the final hold to the last.
    target = parts[0]
    lut = {}
    for part in parts:
        colors = np.full((max(g["id"] for g in meta["geometry"]) + 2, 3), [22, 33, 35], np.uint8)
        for geom in meta["geometry"]:
            body = geom["body"]
            if body.startswith(("openarm_left_ee_", "openarm_right_ee_")):
                colors[geom["id"]] = [65, 198, 207]
            elif body == part:
                colors[geom["id"]] = [255, 178, 51]
        lut[part] = colors  # Index -1 is the background.
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    sources = [capture / "blender_rgb" / (s + ".mp4") for s in ("head", "wrist_left", "wrist_right")]
    sources += [capture / "depth.mp4", legacy]
    inputs = []
    for src in sources:
        count, duration = imageio_ffmpeg.count_frames_and_secs(str(src))
        if count != frames or abs(duration - frames / fps) > 0.02:
            raise ValueError(f"Camera timing mismatch in {src.name}")
        inputs.extend(["-i", str(src)])
    filters = [f"[{i}:v]scale=640:480,setsar=1[c{i}]" for i in range(4)]
    filters += ["[4:v]crop=480:360:0:720,scale=640:480,setsar=1[pose]",
                "[5:v]scale=640:480:flags=neighbor,setsar=1[mask]",
                "[c0][c1][c2][c3][mask][pose]xstack=inputs=6:layout=0_0|640_0|1280_0|0_480|640_480|1280_480[out]"]
    with TemporaryDirectory(dir=destination.parent) as tmp:
        output = Path(tmp) / "views.mp4"
        args = [ffmpeg, "-hide_banner", "-loglevel", "error", *inputs, "-f", "rawvideo",
                "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "pipe:0",
                "-filter_complex", ";".join(filters), "-map", "[out]", "-an", "-c:v", "libx264",
                "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-level:v", "4.2",
                "-g", str(fps), "-movflags", "+faststart", str(output)]
        seen = 0
        with subprocess.Popen(args, stdin=subprocess.PIPE) as proc:
            try:
                for chunk in meta["chunks"]:
                    with np.load(head / chunk["file"]) as raw:
                        start, end = chunk["start"], chunk["end"]
                        np.testing.assert_array_equal(times[start:end], raw["timestamps"])
                        masks = raw["geom_id"]
                        if seen != start or len(masks) != end - start:
                            raise ValueError("Discontinuous mask sequence")
                        for ids in masks:
                            target = active[seen] or target
                            proc.stdin.write(lut[target][ids].tobytes())
                            seen += 1
            finally:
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
