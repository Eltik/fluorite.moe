# Studio parity harness

Photographs one character on our Studio and on Warfarin Studio in the same
state, lines the two pictures up and reports how far apart they are, per region.
It is the acceptance test for renderer work: change the shader, run it, read the
number.

## Run it

Needs Google Chrome installed and our frontend running.

```sh
cd frontend
bun run dev                    # in another terminal, port 3000
bun run parity                 # capture both sides, then diff
```

| Command | What it does |
| --- | --- |
| `bun run parity` | Capture both sides, then diff |
| `bun run parity capture --only ours` | Re-shoot our side only (Warfarin's shots are reused) |
| `bun run parity diff` | Re-score the shots already on disk |

| Option | Default | Meaning |
| --- | --- | --- |
| `--id` | `chr_0035_liino` | Character id, the same on both sites |
| `--kind` | `operators` | Our Studio kind |
| `--clip` | the menu's idle loop | Our clip stem, when another clip is wanted |
| `--theirs-clip` | none | The clip Warfarin's side plays in place of its idle loop, as its "All animations" list names it (`relax_sp_01`, `ui_relax_sp_01`). The harness picks it there, waits until it plays, pauses and seeks to `--t`. With both sides, `--clip` must name our copy of the same clip (`a_actor_<name>_<clip>`); a diff of a clip of ours against Warfarin's idle loop is refused. |
| `--moment` | none | A moment of our menu (`special1`, `special2`, `relax`, `reaction`, …), played as the menu plays it, where props are read by state and not by clip. With `capture --only ours`, and not beside `--clip`. A moment the menu does not have fails the capture, and a moment shot is never scored against Warfarin's idle loop |
| `--t` | `0` | Clip time in seconds, both sides. Not always 0: see the first point under "Where it breaks" |
| `--ours` | `http://localhost:3000` | Our frontend |
| `--out` | `/tmp/studio-parity` | Output folder |
| `--max-delta-e` | none | Exit 1 when the whole-figure mean ΔE is above this |
| `--files` | none | A local models folder (an exporter's `--output`): any published model file that also exists in it, at the same path, is served from it to our page. Tests a whole export (props, clips, lights) before it ships |
| `--model` | none | A local `.glb` served to our page in place of the character's published model, to test an export before it ships |
| `--scale` | `1` | Device pixels per CSS pixel on both sides (1 or 2; our canvas caps its own pixel ratio at 2). At 2 a small part such as an iris is scored on four times the pixels, in the same framing |
| `--backdrop` | none | A colour (`#rrggbb`) or one of the Studio's stages (`stage-light`, `stage-dark`) our page is shot on once more, written as `ours-backdrop.png`. A stage is drawn inside the canvas, so effects meet it there and not the page behind. An effect that adds its light to what is behind it shows on a mid grey as it does on neither white nor black, so a composite of the pair misjudges it there. A shot left by an earlier run is removed first, and `ours-state.json` says what this one was shot on. With a stage, Warfarin's side is shot once more on its matching stage (`Light menu`, `Dark menu`) as `theirs-backdrop.png`, so the two stages can be compared at the same frame |
| `--tweak` | none | A `.js` file run in our page before each shot, to try a change without rebuilding. Dev builds expose the character as `window.__studioModel`; a frame is drawn after the script |

A normal loop while working on the renderer: capture both once, then
`bun run parity capture --only ours && bun run parity diff` after each change.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Scored, and within `--max-delta-e` if one was given |
| 1 | Scored, mean ΔE above `--max-delta-e` |
| 2 | The two sides are not comparable, so there is no score to trust |
| 3 | A bad argument, or the capture or the diff itself failed |

Exit 2 covers three cases. The shots on disk were taken at different clip
times (each capture records its time in `<side>-state.json`, and `diff`
refuses a mismatch or a missing side). Warfarin's seek landed on another
time than asked. Or the two silhouettes overlap by less than 0.9, which
means a different pose or framing.

Arguments are strict: an unknown option, a missing value or a non-number
stops the run. `diff` takes only `--id`, `--out` and `--max-delta-e`, since
it scores what is on disk.

Testing a local export: export the character with `endfield-models export`
(see the repository README), then
`bun run parity --model <output>/models/operator/<id>.glb`. Clips, lighting and
menu data still come from the API the dev server points at. To test those
too (the props and their clips come from `endfield-models charinfo`), pass the
export's models folder: `bun run parity --files <output>/models`.

## The whole catalogue

Three operators are not the catalogue: a gain fitted on them left cloth 1.8 L\*
dark on twelve others, and the fur, dye and unramped-cloth bugs only showed
once every operator was shot. Each operator gets its own folder under `--out`,
so a pass is a loop over ids:

```sh
for id in chr_0004_pelica chr_0005_chen chr_0011_seraph; do
  bun run parity capture --only theirs --id "$id" --scale 2
done
for id in chr_0004_pelica chr_0005_chen chr_0011_seraph; do
  bun run parity capture --only ours --id "$id" --scale 2 && bun run parity diff --id "$id"
done
```

Warfarin's shots are the slow half (about a minute each, three when an idle
never loops) and are reused, so only the second loop is repeated after a
change: about 35 seconds an operator. Read `report.json` in each folder;
leave out of any mean the operators whose `alignment.iou` is under 0.9
(Warfarin shows a companion or holds a different pose there). Do not edit
shader sources while a pass is shooting: the dev server reloads the page
mid-shot.

## What it writes

`<out>/<id>/`:

- `theirs-white.png`, `theirs-black.png`, `ours-white.png`, `ours-black.png`: the raw shots, 1280×720 (2560×1440 at `--scale 2`).
- `aligned.png`: our shot laid over Warfarin's framing.
- `heat.png`: Warfarin's shot in grey with the difference painted on it, yellow (ΔE 5) to red (ΔE 40 and up).
- `side.png`: Warfarin, ours, heat map, left to right.
- `ours-parts.png` and `legend.json`: our side with one flat colour per
  material, and which colour is which material.
- `ours-state.json`, `theirs-state.json`: what each side's shots show: the
  clip time asked for, the time the page reported, when it was shot, and for
  ours the clip, the camera (the game's or our fallback framing) and any
  `--tweak` applied.
- `report.json`: the numbers below.

## Reading the numbers

- **alignment**: the scale and shift that lay our silhouette over theirs, and
  how much the two silhouettes overlap (1 is identical). A scale away from 1 or
  an overlap under about 0.95 means the two sides are not in the same pose or
  camera, and the colour numbers mean nothing until that is fixed.
- **mean ΔE**: average colour difference (CIE76) over pixels both silhouettes
  cover. About 2.3 is the smallest difference an eye picks up; under 3 across
  the figure is the parity target.
- **ΔE>10**: share of pixels that are plainly a different colour.
- **lightness / chroma (ours − theirs)**: the direction of the error. Negative
  lightness means we render darker, negative chroma means we render greyer.
- **rim**: the outer 3 px of the silhouette, where the outline is drawn.
  **interior**: everything else. **band 1/5 … 5/5**: horizontal slices of the
  figure, top to bottom.
- **`M_…` rows**: one per material of ours that is visible in the shot, so a
  bad number points at a material. They come from a third shot of our side in
  the Studio's Parts surface view (`ours-parts.png`, one flat colour per
  material, named in `legend.json`).

Two captures of the same build agree to within 0.01 ΔE, so any larger movement
is the change under test.

## How it works

- Our side uses the Studio's `?shot=<seconds>` mode: it plays the menu's idle
  loop (or `?clip=`), pauses it at that time, hides the interface, moves the
  camera to the game's own menu camera and sets `data-studio-shot="ready"` on
  `<html>` once the frame has been drawn.
- Warfarin's side is driven through its interface: dismiss the notices, wait
  for the idle loop, pause, seek, pick the backdrop. The idle is the first
  clip whose time wraps around: the page may play more than one entrance
  clip before it (`chr_0004_pelica`, `chr_0005_chen`), so a change of clip
  length alone does not mean the idle has started.
- Each side is shot on white and on black. Pixels that do not change between
  the two are the character, which gives a silhouette without knowing anything
  about either renderer (`matte` in `diff.ts`).
- `diff.ts` has no I/O and is covered by `diff.test.ts` (`bun test dev/parity`).

## Where it breaks

- A seek on Warfarin's transport bar replays the entrance's fade into the
  idle: at `--t 0` the page holds the pose the entrance left on, which for
  most characters is the idle's first frame and for a few is not
  (chr_0026_lastrite has a hand at her chest: overlap 0.61). Pass a `--t` at
  or past that fade, `states.<entrance>.exit.fade` in the character's
  `menu.json`, and no later than a tenth before the idle's end (Lastrite at
  2.4 s: overlap 0.99).
- Not seeking is worse. Warfarin simulates cloth and hair while it plays, and
  a pause without a seek holds a cape mid-swing that we do not simulate
  (chr_0028_wulfa: 8.2 against 4.5 with the seek). The stills compare the
  animation alone; the swing itself is a difference no still shows.
- Warfarin renames a control (`OK`, `Pause`, `Seek`, `Backgrounds`, `White`,
  `Black`): `captureTheirs` in `cli.ts` times out on that step. Fix the label
  there.
- A character with no menu data on our side has no idle loop and no game
  camera: pass `--clip`, and expect the overlap check to fail on framing.
- A model without clips (a weapon) is shot as it stands. A clip that fails to
  load ends the capture at once with exit 3.
- If either side looks the same on white and on black, its backdrop did not
  change and the diff stops with an error.
- A model with more than 210 materials reuses part colours; the materials that
  share one are scored together and named together (`a + b`).
- The one-pixel border between two materials is not counted in either.
- Glow or translucent effects change with the backdrop, so the matte counts
  them as background and they are not scored.
- Headless Chrome without a GPU falls back to software rendering, which is slow
  and can shade differently. The launch flags ask for the real GPU on macOS.
