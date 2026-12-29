# 3D Printing

3D modelling and printing for a Bambu Lab printer (built for the H3C), done together in a Pi Roam session. People and
the agent share parametric OpenSCAD models with a live 3D view and sliders, slice them with Bambu Studio, and see the
printer's live status.

## What it adds

- **3D Printer** (`mitsuhiko.printing.workshop`): put one in a project. It holds the printer and its live status:
  the job, progress, temperatures, and the filaments loaded in the 9 slots. On first use the plugin finds the printer
  on the network and reads its LAN access code from Bambu Studio's settings on this computer. An Admin can pick
  another printer or type in an access code.
- **3D Model** (`mitsuhiko.printing.model`): one per thing being made, usually in that project's session. It has:
  - **OpenSCAD source** that people and the agent edit at the same time (the Source tab).
  - **Parameters**, declared with OpenSCAD's customizer comments. Everyone sees the same sliders: when one person
    moves a value, it changes for everyone, the agent included.
  - **A live 3D view** on the 330 × 320 mm build plate. The server renders the model after every change; colors come
    from `color()`.
  - **Pins**: click a point on the model and write a note. It goes to the session's agent as your message.
  - **Presets**: saved sets of values ("Leo's version").
  - **Slice**: runs Bambu Studio's CLI with the H3C profiles. Each color is matched to the loaded filament closest
    in color. It reports time, layers and grams per filament.
  - **Open in Bambu Studio**: opens the project on this computer, where a person presses Print.

## For agents

The `mitsuhiko__printing__model` and `mitsuhiko__printing__workshop` namespaces. Run
`api("mitsuhiko__printing__model")` for the rules on writing models:

- `make`, `read`, `edit`, `write`
- `set`: parameter values, as people's sliders set them
- `look`: pictures of the model from chosen sides
- `slice`, `studio`
- `pins`, `pin-done`
- `import`: an STL or 3MF on this computer

Show a model with `pi__things__workspace__open`.

## How it works

- Nothing to install besides Node (which Pi Roam runs on) and Bambu Studio (`/Applications/BambuStudio.app`) for
  slicing. Rendering, previews, projects and pictures run in Node (`toolkit/`): OpenSCAD comes along as its
  official WebAssembly build for Node (`openscad/openscad.js`, run as `node openscad/run.cjs`, a stand-in for the
  `openscad` command) with the Manifold backend. Pictures for `look` are drawn by the toolkit itself from the
  render's mesh (the WebAssembly build has no OpenGL). The live camera view needs `ffmpeg`.
- Fonts: Liberation Sans, Serif and Mono (OpenSCAD's defaults) come along in `openscad/fonts`; a source that names a
  `font` also gets the computer's fonts. Libraries in `~/Documents/OpenSCAD/libraries` (OpenSCAD's own place for
  them) and `OPENSCADPATH` can be included.
- `openscad/` is vendored as is: OpenSCAD 2026.12.29, `OpenSCAD-2026.12.29-WebAssembly-node.zip` from
  <https://files.openscad.org/snapshots/> (SHA-256
  `1a79f1e29fae73ea817dff3ae4fc3f6df5748334b7b1f374f790ae6ab48fc2ed`), GPL-2.0-or-later; it runs as a program of
  its own, in a child process. The fonts are Liberation Fonts 2.1.5 (SIL Open Font License, `openscad/fonts/LICENSE`).
  To update OpenSCAD, replace `openscad/openscad.js` with the newer zip's.
- By default a Bambu Studio project uses one mesh with other colors painted on its triangles (`paint_color`).
  To give detached pieces 100% infill, use `echo("pi:solid", [xmin, ymin, xmax, ymax]);` in OpenSCAD. Each box
  selects a separate part by its plate XY coordinates before centering. Enclose whole pieces with a small margin;
  do not cross triangles or overlap boxes. The rest of the plate keeps its normal infill. Open as a project in
  Bambu Studio; exporting plain geometry loses these settings.
- To preview one bed and export all beds in one 3MF, expose a numeric `Plate` parameter and emit
  `echo("pi:plates", "Plate", count, min(Plate, count));` when rendering a printable kit. Use the same
  clamped index for geometry. The toolkit renders the other beds with `-D Plate=n` (1–16), adjusts the
  preview selector range, preserves per-bed solid and grain settings, and totals the slice across beds.
  The combined project must use at most nine filament colors. Omit the marker for ordinary single renders.
- For directional wood grain, declare `pi_grain_mask=false;` under Hidden. In the normal branch echo
  `echo("pi:grain");` once. When `pi_grain_mask` is true, generate only the modifier volume in the same
  coordinate frame, intersecting the top layer. The 3MF uses aligned top paths at 45° with 135° inside
  the mask. Inspect the sliced top layer in Bambu Studio; the solid preview intentionally stays flat.
- Model files live in `~/.local/share/pi-3d-printing/models/<id>/`; the printer setup is in
  `~/.local/share/pi-3d-printing/printer.json`.
- Printer status comes from the printer's local MQTT (port 8883), read only. In cloud mode the printer accepts no
  control commands from here, so printing happens in Bambu Studio.

## Developing

```sh
npm install --ignore-scripts && ./scripts/link-dev.sh   # type-check against the Pi checkout
npx tsc -p . && npx biome check .
```
