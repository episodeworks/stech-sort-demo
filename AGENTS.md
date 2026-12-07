# Maintaining the robot task catalog

The public catalog at https://episodeworks.github.io/stech-sort-demo/ is served by GitHub Pages from the root of main. Edit the static HTML, CSS, JS and media directly. Keep .nojekyll. Use the HTTPS origin and the Mac Keychain for git authentication.

## Publishing

- Update the existing kebab-case directory for a revision. Create a new directory and catalog card for a distinct task. Preserve media for other tasks.
- Keep index.html, views.mp4, and a 16:9 cover.jpg together in each task directory. Some tasks also have a downloadable film. Place the “← All tasks” link to ../ first inside main.
- Root cards show the image, duration, category and one-sentence task description. Update the footer count when adding or removing a task. Use paper #f3f3eb, ink #182c2b and accent #006e61.
- Make focused commits, push with git (including files over 25 MB), and verify the live deployment. Never force-push or rewrite deployed history.

## Video playback

- Keep the atlas video mounted at a fixed 1px size with opacity 0 and pointer-events none. Avoid hidden or display:none on the video. Set playsinline and webkit-playsinline attributes and set muted and playsInline in JS.
- Keep Play enabled on first load. In the same user gesture, call load() when readyState < 2 and then play(). Seek to the first frame on loadedmetadata and display playback errors.
- Prefer requestVideoFrameCallback with a requestAnimationFrame fallback. Keep the clock, canvas views and subtask navigation on the same episode timebase. Use H.264 MP4 with faststart and prefer level 4.2 or lower.

## Release checks

Use curl on the public catalog, changed demo, and every changed MP4. Require HTTP 200. Check that the deployed page matches the revision just pushed. MP4s must support byte ranges for seeking.

Run the following from the checkout with an external Playwright installation and its WebKit and Chromium browsers. Keep browser tooling and screenshots outside the deployed site. The optional task directory limits the run. Omitting it checks every catalog entry.

```sh
node tools/check-playback.cjs https://episodeworks.github.io/stech-sort-demo/ /tmp/stech-playback four-way-sort
```

If this Mac uses the Codex bundled runtime, set NODE_PATH to the node_modules directory reported by that runtime. Run its playwright/cli.js install webkit chromium --only-shell once to provision the browsers. Review the saved playback screenshots on both engines for the right task, orientation and camera contents.

## Four-way hardware sort

This pilot uses four subtask chapters, three RGB cameras, head depth, head segmentation, an isolated robot pose, and arm trajectories. The RGB segmentation overlay marks both grippers and all four loose parts from the first frame. Use visible head-camera geometry IDs, keep bin samples in the dimmed background, and hide markers for fully occluded parts. Depth uses recorded float32 optical-axis metres. The web preview maps distance to grayscale with fixed 77–85 cm (tray) and 30–165 cm (full) display windows. Keep the preview transfer knots in the atlas builder and player aligned.

To reproduce the atlas from the original S-Tech v4 recording with the simulation project's Python environment:

```sh
~/site-sim-teleop/.venv/bin/python tools/build-sort-atlas.py ~/site-sim-teleop/out/estech_demo/v4 four-way-sort/views.mp4
```

After replacing the atlas, update its version in the demo page and align chapter boundaries and trajectories with the recording. The original 30 Hz episode is stored in the simulation project.
