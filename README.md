# 3D Printing

3D modelling and printing for a Bambu Lab printer (built for the H3C), done together in a Pi Roam session. People and
the agent share parametric OpenSCAD models with a live 3D view and sliders, slice them with Bambu Studio, and see the
printer's live status.

## What it adds

- **3D Printing** (`mitsuhiko.printing.workshop`): put one in a project. It holds the printer and its live status:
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

- Rendering, previews, projects and slicing run in `toolkit/printing.py` (Python standard library only). It uses
  OpenSCAD (`brew install --cask openscad@snapshot`) with the Manifold backend and
  `/Applications/BambuStudio.app`.
- A Bambu Studio project is one closed solid in the largest color, with the other colors painted on its triangles
  (Bambu's `paint_color`), so the parts never overlap or leave holes.
- Model files live in `~/.local/share/pi-3d-printing/models/<id>/`; the printer setup is in
  `~/.local/share/pi-3d-printing/printer.json`.
- Printer status comes from the printer's local MQTT (port 8883), read only. In cloud mode the printer accepts no
  control commands from here, so printing happens in Bambu Studio.

## Developing

```sh
npm install --ignore-scripts && ./scripts/link-dev.sh   # type-check against the Pi checkout
npx tsc -p . && npx biome check .
```
