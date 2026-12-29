# OpenSCAD for Node

`openscad.js` is OpenSCAD 2026.12.29's official WebAssembly build for Node, unchanged:
`OpenSCAD-2026.12.29-WebAssembly-node.zip` from <https://files.openscad.org/snapshots/>
(SHA-256 `1a79f1e29fae73ea817dff3ae4fc3f6df5748334b7b1f374f790ae6ab48fc2ed`). OpenSCAD is free software under the GNU
General Public License, version 2 or later (`COPYING`); its source is at <https://github.com/openscad/openscad>.

`run.cjs` runs it like the `openscad` command (`node run.cjs <arguments>`): the plugin starts it as a program of its own.

`fonts/` holds the Liberation Fonts 2.1.5 (SIL Open Font License 1.1, `fonts/LICENSE`), OpenSCAD's default fonts.

To update: download the newer `…-WebAssembly-node.zip`, check its `.sha256`, put its `openscad.js` here, and change the
version and checksum here (and the version in the plugin's README).
