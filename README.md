# 3D Printing

3D modelling and printing for a Bambu Lab printer (built for the H3C), done together in a Pi Roam session. People and
the agent share parametric OpenSCAD models with a live 3D view and sliders, slice them with Bambu Studio, and see the
printer's live status.

![A model in the 3D Printing plugin: the live 3D view of a knitted koala and its parameters](docs/screenshots/model.png)

## What it adds

- **3D Model** (`mitsuhiko.printing.model`): one per thing being made, usually in that project's session. It has:
  - **OpenSCAD source** that people and the agent edit at the same time (the Source tab).
  - **Parameters**, declared with OpenSCAD's customizer comments. Everyone sees the same sliders: when one person
    moves a value, it changes for everyone, the agent included.
  - **A live 3D view** on the 330 × 320 mm build plate. The server renders the model after every change; colors come
    from `color()`.
  - **Pins**: click a point on the model and write a note. It goes to the session's agent as your message.
  - **Presets**: saved sets of values ("Leo's version").
  - **Slice**: Bambu Studio's command line with the H3C profiles. Each color goes on the loaded filament closest in
    color, with that filament's profile (PLA Matte, PETG, …). It reports time, layers and grams per filament.
  - **Download 3MF** and **Open in Bambu Studio**: the project with the printer's settings in it, where a person
    presses Print.
- **3D Printer** (`mitsuhiko.printing.workshop`): put one in a project. It holds the printer and its live status:
  the job, progress, temperatures, the camera, and the filaments loaded in the 9 slots. On first use the plugin finds
  the printer on the network and reads its LAN access code from Bambu Studio's settings on this computer. An Admin
  can pick another printer or type in an access code.

## For agents

The `mitsuhiko__printing__model` and `mitsuhiko__printing__workshop` namespaces. Run
`api("mitsuhiko__printing__model")` for the rules on writing models:

- `make`, `read`, `edit`, `write`
- `set`: parameter values, as people's sliders set them
- `look`: pictures of the model from chosen sides
- `slice`, `studio`
- `pins`, `pin-done`
- `import`: an STL or 3MF on this computer

Show a model with `pi__things__workspace__open`. What `look` gives the agent:

![The koala as the agent sees it with look: a shaded picture with outlines](docs/screenshots/look.png)

## What it needs

- **Node**, which Pi Roam runs on. OpenSCAD comes with the plugin (its WebAssembly build); nothing else to install
  for modelling.
- **Bambu Studio** (`/Applications/BambuStudio.app`) for slicing and opening projects, and for the printer's access
  code.
- **ffmpeg** for the live camera view only (the printer streams H.264 over RTSPS).

## Model markers

A model's source can ask for more than one painted mesh with `echo()` lines the toolkit reads:

- **Solid pieces**: `echo("pi:solid", [xmin, ymin, xmax, ymax]);` gives the detached pieces inside that box (plate XY
  coordinates, before centering) 100% infill as parts of their own. Enclose whole pieces with a small margin; do not
  cross triangles or overlap boxes. The rest of the plate keeps its normal infill. Open it as a project in Bambu
  Studio: exporting plain geometry loses these settings.
- **Several plates**: expose a numeric `Plate` parameter and emit `echo("pi:plates", "Plate", count, min(Plate,
  count));`, using the same clamped index for the geometry. The preview shows one plate; the toolkit renders the
  others with `-D Plate=n` (1–16) into one project, keeps each plate's solid and grain settings, and totals the slice.
  The combined project must use at most nine filament colors.
- **Wood grain**: declare `pi_grain_mask = false;` under Hidden and echo `echo("pi:grain");` once in the normal
  branch. When `pi_grain_mask` is true, make only the modifier volume in the same coordinate frame, intersecting the
  top layer. The project prints aligned top paths at 45°, and 135° inside the mask.

## How it works

- `src/server.ts` serves the things; renders, pictures, projects and slices run in `src/toolkit/` (TypeScript, no
  dependencies). OpenSCAD is the official WebAssembly build for Node in `vendor/openscad/`, run as `node
  vendor/openscad/run.cjs <arguments>` in a child process (the same arguments as the `openscad` command), with the
  Manifold backend.
- Pictures for `look` are drawn by the toolkit from the render's mesh (the WebAssembly build has no OpenGL); a look
  after a render reuses that render.
- Fonts: Liberation Sans, Serif and Mono (OpenSCAD's defaults) come along in `vendor/openscad/fonts`; a source that
  names a `font` also gets the computer's fonts. Libraries in `~/Documents/OpenSCAD/libraries` and `OPENSCADPATH` can
  be included.
- Model files live in `~/.local/share/pi-3d-printing/models/<id>/`; the printer setup is in
  `~/.local/share/pi-3d-printing/printer.json`.
- Printer status comes from the printer's local MQTT (port 8883), read only. In cloud mode the printer accepts no
  control commands from here, so printing happens in Bambu Studio.

## Repository

```text
plugin.json            the manifest
src/                   the plugin: server.ts, worker.ts (the agents' tools), web.tsx (the views), contract.ts
src/toolkit/           OpenSCAD runs, meshes, previews, Bambu Studio projects, pictures, slicing
vendor/openscad/       OpenSCAD 2026.12.29 for Node and the Liberation fonts (see its README for licenses)
test/                  tests of the toolkit
docs/screenshots/      the pictures above
```

```sh
npm install --ignore-scripts
npm run check    # TypeScript, Biome, pi-roam plugin check
npm test
```

To update OpenSCAD, follow `vendor/openscad/README.md`.
