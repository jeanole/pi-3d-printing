#!/usr/bin/env python3
"""The 3D Printing plugin's toolkit: OpenSCAD in, Bambu Studio projects, previews and slices out.

Standard library only (run with any python3 >= 3.9). Every command prints one JSON object on stdout.

  printing.py render  --scad FILE --values JSON --out DIR [--name NAME]
      OpenSCAD customizer parameters (DIR/params.json), the colored mesh split by color (DIR/preview.json for the
      page's 3D view), and a Bambu Studio project (DIR/project.3mf) with one part per color, each on its own filament.
  printing.py picture --scad FILE --values JSON --out FILE.png [--view iso|front|back|left|right|top|bottom]
      A picture of the model rendered by OpenSCAD (what the agent looks at).
  printing.py slice   --project DIR/project.3mf --out DIR [--trays JSON]
      Slices the project with the H3C profiles in Bambu Studio's CLI: time, grams per filament, the sliced 3MF.
  printing.py settle  --project DIR/project.3mf --out FILE.3mf [--trays JSON]
      The project with the H3C settings and filaments in it (what Bambu Studio opens as a whole project), unsliced.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import uuid
import xml.etree.ElementTree as ET
import zipfile
from array import array
from pathlib import Path

OPENSCAD = os.environ.get("PRINTING_OPENSCAD") or shutil.which("openscad") or "/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD"
STUDIO = os.environ.get("PRINTING_STUDIO", "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio")
PROFILES = Path(os.environ.get("PRINTING_PROFILES", "/Applications/BambuStudio.app/Contents/Resources/profiles/BBL"))
MACHINE = os.environ.get("PRINTING_MACHINE", "Bambu Lab H3C 0.4 nozzle")
PROCESS = os.environ.get("PRINTING_PROCESS", "0.20mm Standard @BBL H3C")
PRINTER_SUFFIX = "@BBL H3C"
DEFAULT_FILAMENT = f"Bambu PLA Basic {PRINTER_SUFFIX}"
PLATE = (330.0, 320.0, 325.0)
BED = "Textured PEI Plate"
MAX_FILAMENTS = 9

NS = {"m": "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"}


def out(obj) -> None:
    sys.stdout.write(json.dumps(obj))
    sys.stdout.write("\n")


def fail(message: str, **more) -> None:
    out({"ok": False, "error": message, **more})
    sys.exit(0)


# ---------------------------------------------------------------- OpenSCAD

def scad_value(value) -> str:
    """A JSON value as an OpenSCAD literal for -D."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(float(value)) if isinstance(value, float) else str(value)
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, list):
        return "[" + ",".join(scad_value(v) for v in value) + "]"
    raise ValueError(f"unsupported value {value!r}")


def defines(values: dict) -> list[str]:
    args: list[str] = []
    for name, value in values.items():
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            continue
        args += ["-D", f"{name}={scad_value(value)}"]
    return args


def run_openscad(args: list[str], cwd: Path, timeout: int = 300) -> tuple[int, str]:
    try:
        p = subprocess.run([OPENSCAD, *args], cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, "OpenSCAD took longer than %d s" % timeout
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def log_lines(log: str) -> dict:
    echo, warnings, errors = [], [], []
    for line in log.splitlines():
        if line.startswith("ECHO:"):
            echo.append(line[5:].strip())
        elif line.startswith("WARNING:"):
            warnings.append(line[8:].strip())
        elif line.startswith("ERROR:") or "Parser error" in line:
            errors.append(line.replace("ERROR:", "").strip())
    return {"echo": echo[:50], "warnings": warnings[:50], "errors": errors[:20]}


def param_defs(scad: Path) -> dict:
    code, log = run_openscad(["--export-format", "param", "-o", "-", scad.name], scad.parent, timeout=60)
    text = log.strip()
    start = text.find("{")
    if start < 0:
        return {"parameters": []}
    try:
        return json.JSONDecoder().raw_decode(text[start:])[0]
    except json.JSONDecodeError:
        return {"parameters": []}


# ---------------------------------------------------------------- 3MF reading

def read_3mf(path: Path):
    """Every mesh object of a 3MF as one mesh: (verts, tris, colors), `colors[i]` the display color of triangle i."""
    verts: list = []
    tris: list = []
    tcolors: list = []
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if n.lower().endswith(".model")]
        for name in names:
            root = ET.fromstring(z.read(name))
            colors: dict = {}
            for res in root.iter():
                tag = res.tag.split("}")[-1]
                if tag in ("basematerials", "colorgroup"):
                    colors[res.get("id")] = [((b.get("displaycolor") or b.get("color") or "#C0C0C0")[:7]).upper() for b in res]
            for obj in root.iter("{%s}object" % NS["m"]):
                mesh = obj.find("m:mesh", NS)
                if mesh is None:
                    continue
                opid, opindex = obj.get("pid"), obj.get("pindex")
                base = len(verts)
                verts.extend((float(v.get("x")), float(v.get("y")), float(v.get("z"))) for v in mesh.find("m:vertices", NS))
                for t in mesh.find("m:triangles", NS):
                    pid = t.get("pid", opid)
                    pindex = t.get("p1", opindex)
                    color = "#F9D72C"
                    if pid in colors and pindex is not None and 0 <= int(pindex) < len(colors[pid]):
                        color = colors[pid][int(pindex)]
                    tris.append((int(t.get("v1")) + base, int(t.get("v2")) + base, int(t.get("v3")) + base))
                    tcolors.append(color)
    return verts, tris, tcolors


def read_stl(path: Path):
    data = path.read_bytes()
    verts, tris, remap = [], [], {}

    def vid(p):
        j = remap.get(p)
        if j is None:
            j = len(verts)
            remap[p] = j
            verts.append(p)
        return j

    if data[:5] == b"solid" and b"facet" in data[:1000]:
        pts = re.findall(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", data)
        for i in range(0, len(pts) - 2, 3):
            tris.append(tuple(vid(tuple(float(x) for x in pts[i + k])) for k in range(3)))
    else:
        n = struct.unpack_from("<I", data, 80)[0]
        for i in range(n):
            o = 84 + i * 50 + 12
            f = struct.unpack_from("<9f", data, o)
            tris.append((vid(f[0:3]), vid(f[3:6]), vid(f[6:9])))
    return verts, tris, ["#C0C0C0"] * len(tris)


def hex_to_rgb(h: str):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def tri_area(verts, t) -> float:
    a, b, c = verts[t[0]], verts[t[1]], verts[t[2]]
    u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
    v = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
    x, y, z = u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]
    return math.sqrt(x * x + y * y + z * z) / 2


def palette_of(verts, tris, tcolors, limit: int = MAX_FILAMENTS):
    """The colors by surface area, largest first, at most `limit` (the rest mapped to their nearest kept color):
    ([{color, area}], {color: kept color})."""
    area: dict = {}
    for t, c in zip(tris, tcolors):
        area[c] = area.get(c, 0.0) + tri_area(verts, t)
    order = sorted(area, key=lambda c: -area[c])
    kept = order[:limit]
    mapping = {c: c for c in kept}
    for c in order[limit:]:
        r = hex_to_rgb(c)
        near = min(kept, key=lambda k: sum((a - b) ** 2 for a, b in zip(hex_to_rgb(k), r)))
        mapping[c] = near
        area[near] += area[c]
    return [{"color": c, "area": round(area[c], 1)} for c in kept], mapping


def bbox_of(verts):
    if not verts:
        return [0, 0, 0], [0, 0, 0]
    lo = [min(p[k] for p in verts) for k in range(3)]
    hi = [max(p[k] for p in verts) for k in range(3)]
    return lo, hi


def b64(arr: array) -> str:
    if sys.byteorder != "little":
        arr.byteswap()
    return base64.b64encode(arr.tobytes()).decode()


# Bambu Studio's paint codes (TriangleSelector's serialization) of a whole triangle in filament n (1-based).
def paint_code(n: int) -> str:
    if n < 3:
        return "%X" % (n << 2)
    return "%XC" % (n - 3)


def write_preview(verts, tris, tcolors, mapping, palette, lo, hi, path: Path) -> list:
    """The page's preview: per color its positions (float32, model centered in XY, standing on z=0) and indices."""
    cx, cy, z0 = (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]
    index = {p["color"]: i for i, p in enumerate(palette)}
    groups = [([], array("f"), array("I"), {}) for _ in palette]
    for t, c in zip(tris, tcolors):
        _, pos, idx, remap = groups[index[mapping[c]]]
        for vi in t:
            j = remap.get(vi)
            if j is None:
                j = len(remap)
                remap[vi] = j
                x, y, z = verts[vi]
                pos.extend((x - cx, y - cy, z - z0))
            idx.append(j)
    parts = []
    for i, (p, (_, pos, idx, _)) in enumerate(zip(palette, groups)):
        parts.append({"name": f"Color {i + 1}", "color": p["color"], "filament": i + 1, "triangles": len(idx) // 3,
                      "area": p["area"], "positions": b64(pos), "indices": b64(idx)})
    size = [round(hi[k] - lo[k], 2) for k in range(3)]
    path.write_text(json.dumps({"size": size, "parts": parts}))
    return [{k: v for k, v in p.items() if k not in ("positions", "indices")} for p in parts]


def solid_regions(info):
    """Consume echo("pi:solid", [xmin,ymin,xmax,ymax]) for detached pieces only."""
    regions, messages = [], []
    for line in info.get('echo', []):
        if not line.startswith('"pi:solid", '):
            messages.append(line)
            continue
        box = json.loads(line.split(', ', 1)[1])
        if not (isinstance(box, list) and len(box) == 4 and
                all(type(n) in (float, int) and math.isfinite(n) for n in box) and
                box[0] < box[2] and box[1] < box[3]):
            raise ValueError('pi:solid needs [xmin,ymin,xmax,ymax]')
        regions.append(box)
    if regions:
        messages.append(f'100% zig-zag infill: {len(regions)} solid region(s)')
        info['echo'] = messages
    return regions


def project_meshes(verts, tris, tcolors, regions):
    """One ordinary volume, plus one volume per explicitly solid region.
    Reindex without transforming: each volume shares the original plate origin."""
    if not regions:
        yield False, verts, tris, tcolors
        return
    def group(x, y, z):
        return next((i for i, (l, b, r, t) in enumerate(regions, 1) if l <= x <= r and b <= y <= t), 0)
    groups = [group(*v) for v in verts]
    buckets = [({}, [], [], []) for _ in range(len(regions) + 1)]
    for (a, b, c), col in zip(tris, tcolors):
        k = groups[a]
        if k != groups[b] or k != groups[c]:
            raise ValueError('pi:solid boundary crosses a mesh; select whole detached pieces')
        remap, vs, faces, colors = buckets[k]
        face = []
        for v in (a, b, c):
            if v not in remap:
                remap[v] = len(vs)
                vs.append(verts[v])
            face.append(remap[v])
        faces.append(face)
        colors.append(col)
    for k, (_, vs, faces, colors) in enumerate(buckets):
        if faces:
            yield k != 0, vs, faces, colors
        elif k:
            raise ValueError('pi:solid region contains no pieces')


def plate_model(verts, tris, tcolors, mapping, palette, lo, hi, name, regions, grain, offset):
    """A Bambu Studio project: painted assembly with optional solid-infill parts."""
    def uid():
        return str(uuid.uuid4())

    cx, cy, z0 = (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]
    index = {p["color"]: i + 1 for i, p in enumerate(palette)}
    safe = name.replace("&", "&amp;").replace("<", "&lt;").replace('"', "&quot;")
    meshes, components, parts = [], [], []
    solid_number = 0
    def volumes():
        yield from project_meshes(verts, tris, tcolors, regions)
        if grain is not None:
            yield False, grain[0], grain[1], None

    for i, (solid, points, faces, colors) in enumerate(volumes()):
        modifier = colors is None
        # Reserve id 2 for the enclosing assembly.
        pid = offset + (i + 2 if i else 1)
        solid_number += int(solid)
        label = f"Solid {solid_number} (100%)" if solid else safe
        if modifier:
            label = 'Wood grain - 135 degrees'
        extruder = index[mapping[colors[0]]] if solid else 1
        vs = "\n".join(f'     <vertex x="{x - cx:.6g}" y="{y - cy:.6g}" z="{z - z0:.6g}"/>' for x, y, z in points)
        rows = []
        for j, (a, b, c) in enumerate(faces):
            n = extruder if modifier else index[mapping[colors[j]]]
            paint = "" if n == extruder else f' paint_color="{paint_code(n)}"'
            rows.append(f'     <triangle v1="{a}" v2="{b}" v3="{c}"{paint}/>')
        ts = "\n".join(rows)
        meshes.append(f'  <object id="{pid}" p:UUID="{uid()}" type="model">\n   <mesh>\n    <vertices>\n{vs}\n    </vertices>\n'
                      f'    <triangles>\n{ts}\n    </triangles>\n   </mesh>\n  </object>\n')
        components.append(f'    <component p:path="/3D/Objects/object_1.model" objectid="{pid}" p:UUID="{uid()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n')
        config = ('      <metadata key="sparse_infill_density" value="100%"/>\n'
                  '      <metadata key="sparse_infill_pattern" value="zig-zag"/>\n') if solid else ''
        subtype = 'modifier_part' if modifier else 'normal_part'
        if modifier:
            config = '      <metadata key="infill_direction" value="135"/>\n'
        else:
            config += f'      <metadata key="extruder" value="{extruder}"/>\n'
        parts.append(f'    <part id="{pid}" subtype="{subtype}">\n'
                     f'      <metadata key="name" value="{label}"/>\n'
                     '      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n'
                     f'{config}    </part>\n')
    head = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
            'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" '
            'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n')
    obj_model = (head + ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n'
                 + ''.join(meshes) + ' </resources>\n <build/>\n</model>\n')
    return head, obj_model, ''.join(components), ''.join(parts), grain is not None


def write_project(verts, tris, tcolors, mapping, palette, lo, hi, path: Path, name: str, regions=(), grain=None, plates=None) -> None:
    def uid():
        return str(uuid.uuid4())

    plates = plates or [((verts, tris, tcolors), regions, grain)]
    objects, items, configs, beds, files, links = [], [], [], [], [], []
    cols = math.ceil(math.sqrt(len(plates)))
    safe = name.replace('&', '&amp;').replace('<', '&lt;').replace('"', '&quot;')
    # Studio resolves volume IDs across the entire archive, not per model file.
    offset = 0
    for i, (mesh, solids, mask) in enumerate(plates):
        n, oid = i + 1, offset + 2
        title = name if len(plates) == 1 else f'{name} - Plate {n}'
        label = safe if len(plates) == 1 else f'Plate {n}'
        head, model, components, parts, satin = plate_model(*mesh, mapping, palette, *bbox_of(mesh[0]), title, solids, mask, offset)
        offset += components.count('<component ') + 1
        filename = f'3D/Objects/object_{n}.model'
        files.append((filename, model))
        links.append(f' <Relationship Target="/{filename}" Id="rel-{n}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n')
        components = components.replace('3D/Objects/object_1.model', filename)
        objects.append(f'  <object id="{oid}" p:UUID="{uid()}" type="model">\n   <components>\n{components}   </components>\n  </object>\n')
        # Bambu Studio lays out its beds in a square grid with 20% gaps.
        px = PLATE[0] * (.5 + 1.2 * (i % cols))
        py = PLATE[1] * (.5 - 1.2 * (i // cols))
        items.append(f'  <item objectid="{oid}" p:UUID="{uid()}" transform="1 0 0 0 1 0 0 0 1 {px} {py} 0" printable="1"/>\n')
        configs.append(f'  <object id="{oid}">\n    <metadata key="name" value="{label}"/>\n    <metadata key="extruder" value="1"/>\n'
                       + ('    <metadata key="top_surface_pattern" value="alignedrectilinear"/>\n'
                          '    <metadata key="infill_direction" value="45"/>\n' if satin else '')
                       + parts + '  </object>\n')
        beds.append(f'  <plate>\n    <metadata key="plater_id" value="{n}"/>\n    <metadata key="plater_name" value="{label if len(plates)>1 else ""}"/>\n'
                    '    <metadata key="locked" value="false"/>\n    <model_instance>\n'
                    f'      <metadata key="object_id" value="{oid}"/>\n      <metadata key="instance_id" value="0"/>\n'
                    f'      <metadata key="identify_id" value="{n}"/>\n    </model_instance>\n  </plate>\n')
    root_model = (head + ' <metadata name="Application">BambuStudio-02.09.02.65</metadata>\n'
                  ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n'
                  f' <metadata name="Title">{safe}</metadata>\n <resources>\n' + ''.join(objects) +
                  f' </resources>\n <build p:UUID="{uid()}">\n' + ''.join(items) + ' </build>\n</model>\n')
    model_settings = ('<?xml version="1.0" encoding="UTF-8"?>\n<config>\n' + ''.join(configs) + ''.join(beds) + '</config>\n')
    content_types = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
        ' <Default Extension="png" ContentType="image/png"/>\n'
        ' <Default Extension="config" ContentType="text/xml"/>\n</Types>\n')
    rels = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
            ' <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
            '</Relationships>\n')
    model_rels = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
                  + ''.join(links) +
                  '</Relationships>\n')
    tmp = path.with_suffix(".tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("3D/3dmodel.model", root_model)
        z.writestr("3D/_rels/3dmodel.model.rels", model_rels)
        for filename, model in files:
            z.writestr(filename, model)
        z.writestr("Metadata/model_settings.config", model_settings)
    tmp.replace(path)


# ---------------------------------------------------------------- commands

def cmd_render(a) -> None:
    scad = Path(a.scad).resolve()
    outdir = Path(a.out).resolve()
    outdir.mkdir(parents=True, exist_ok=True)
    values = json.loads(a.values or "{}")
    defs = param_defs(scad)
    (outdir / "params.json").write_text(json.dumps(defs))
    known = {p["name"] for p in defs.get("parameters", [])}
    applied = {k: v for k, v in values.items() if k in known}
    raw = outdir / "raw.3mf"
    selected = render_plate(scad, applied, raw, defs)
    mesh, info, grain = selected
    marker = next((e for e in info['echo'] if e.startswith('"pi:plates", ')), None)
    if not marker:
        return finish(mesh, outdir, a.name or scad.stem, defs, info, grain)
    _, key, count, current = json.loads('[' + marker + ']')
    if key not in known or type(count) is not int or type(current) is not int or not 1 <= current <= count <= 16:
        fail('Invalid pi:plates selector, count or index', params=defs)
    for param in defs['parameters']:
        if param['name'] == key:
            param.update(min=1, max=count, step=1)
    (outdir / "params.json").write_text(json.dumps(defs))
    info['echo'].remove(marker)
    info['echo'].insert(0, f'Preview {current}/{count}. Bambu Studio project includes all {count} plates.')
    plates, colors = [], {}
    with tempfile.TemporaryDirectory() as work:
        for n in range(1, count+1):
            if n == current:
                m, report, mask = selected
            else:
                m, report, mask = render_plate(scad, {**applied, key:n}, Path(work)/f'{n}.3mf', defs)
                if f'"pi:plates", "{key}", {count}, {n}' not in report['echo']:
                    fail(f'Plate {n} did not confirm the requested index', params=defs)
                info['warnings'].extend(f'Plate {n}: {w}' for w in report['warnings'])
            for color in palette_of(*m, limit=MAX_FILAMENTS+1)[0]:
                colors.setdefault(color['color'], color)
            if len(colors) > MAX_FILAMENTS:
                fail('Combined project exceeds the nine filament limit', params=defs)
            plates.append((m, solid_regions(report), mask))
    finish(mesh, outdir, a.name or scad.stem, defs, info, grain, plates, list(colors.values()))


def render_plate(scad, applied, raw, defs):
    if raw.exists():
        raw.unlink()
    code, log = run_openscad(["--backend=manifold", "-O", "export-3mf/color-mode=model", "-o", str(raw), *defines(applied), scad.name], scad.parent)
    info = log_lines(log)
    if code != 0 or not raw.exists():
        fail("OpenSCAD failed" + (": " + info["errors"][0] if info["errors"] else ""), params=defs, log=log[-4000:], **info)
    mesh = read_3mf(raw)
    if not mesh[1]:
        fail("The model is empty: OpenSCAD made no 3D geometry", params=defs, **info)
    grain = None
    if '"pi:grain"' in info['echo']:
        info['echo'].remove('"pi:grain"')
        # Same coordinate frame as the normal mesh; never add to preview/palette.
        with tempfile.TemporaryDirectory() as tmp:
            mask = Path(tmp) / 'grain.stl'
            code, log = run_openscad(['--backend=manifold', '--export-format', 'binstl', '-o', str(mask),
                                      *defines(applied), '-D', 'pi_grain_mask=true', scad.name], scad.parent)
            if code or not mask.exists():
                fail('Missing grain modifier', params=defs, log=log[-2500:])
            grain = read_stl(mask)
        info['echo'].append('Satin grain: inspect 45/135 degree paths in Bambu Studio after slicing.')
    return mesh, info, grain


def finish(mesh, outdir: Path, name: str, defs: dict, info: dict, grain=None, plates=None, combined=None) -> None:
    verts, tris, tcolors = mesh
    palette, mapping = (combined, {c["color"]: c["color"] for c in combined}) if combined else palette_of(verts, tris, tcolors)
    lo, hi = bbox_of(verts)
    # Multi-plate assemblies can have more display colors than a single print.
    # Both palettes are sorted by area, so the first MAX_FILAMENTS remain the
    # exact, ordered project palette used for paint codes and material selection.
    display, display_mapping = palette, mapping
    if '"pi:preview"' in info.get('echo', []):
        info['echo'].remove('"pi:preview"')
        if len(mapping) > MAX_FILAMENTS:
            display, display_mapping = palette_of(verts, tris, tcolors, limit=min(64, len(mapping)))
    parts = write_preview(verts, tris, tcolors, display_mapping, display, lo, hi, outdir / "preview.json")
    write_project(verts, tris, tcolors, mapping, palette, lo, hi, outdir / "project.3mf", name, () if plates else solid_regions(info), grain, plates)
    size = [round(hi[k] - lo[k], 2) for k in range(3)]
    fits = size[0] <= PLATE[0] and size[1] <= PLATE[1] and size[2] <= PLATE[2]
    if plates:
        for m, _, _ in plates:
            a, b = bbox_of(m[0])
            fits = fits and all(b[i]-a[i] <= PLATE[i]+.001 for i in range(3))
    warnings = list(info.get("warnings", []))
    if not fits and plates:
        warnings.insert(0, "One or more plates exceed the build volume")
    elif not fits:
        warnings.insert(0, f"The model ({size[0]} x {size[1]} x {size[2]} mm) is larger than the build plate ({PLATE[0]:g} x {PLATE[1]:g} x {PLATE[2]:g} mm)")
    out({"ok": True, "params": defs, "size": size, "fits": fits, "palette": parts,
         "triangles": len(tris), "echo": info.get("echo", []), "warnings": warnings})


def cmd_import(a) -> None:
    src = Path(a.file).resolve()
    outdir = Path(a.out).resolve()
    outdir.mkdir(parents=True, exist_ok=True)
    mesh = read_stl(src) if src.suffix.lower() == ".stl" else read_3mf(src)
    if not mesh[1]:
        fail("No mesh found in " + src.name)
    finish(mesh, outdir, a.name or src.stem, {"parameters": []}, {})


VIEWS = {
    "iso": "0,0,0,55,0,25,0",
    "front": "0,0,0,90,0,0,0",
    "back": "0,0,0,90,0,180,0",
    "left": "0,0,0,90,0,270,0",
    "right": "0,0,0,90,0,90,0",
    "top": "0,0,0,0,0,0,0",
    "bottom": "0,0,0,180,0,0,0",
}


def cmd_picture(a) -> None:
    scad = Path(a.scad).resolve()
    png = Path(a.out).resolve()
    png.parent.mkdir(parents=True, exist_ok=True)
    values = json.loads(a.values or "{}")
    known = {p["name"] for p in param_defs(scad).get("parameters", [])}
    applied = {k: v for k, v in values.items() if k in known}
    cam = VIEWS.get(a.view, VIEWS["iso"])
    code, log = run_openscad(["--backend=manifold", "--render", "--camera", cam, "--viewall", "--autocenter",
                              "--imgsize", a.size, "--colorscheme", "Tomorrow", "--projection", "p",
                              "-o", str(png), *defines(applied), scad.name], scad.parent)
    if code != 0 or not png.exists():
        fail("OpenSCAD could not draw the model", log=log[-3000:], **log_lines(log))
    out({"ok": True, "png": str(png)})


def index_profiles(kind: str) -> dict:
    found = {}
    for p in (PROFILES / kind).rglob("*.json"):
        try:
            d = json.loads(p.read_text())
        except Exception:
            continue
        if "name" in d:
            found[d["name"]] = d
    return found


def resolve(idx: dict, name: str) -> dict:
    d = idx[name]
    base = resolve(idx, d["inherits"]) if d.get("inherits") else {}
    merged = {**base, **d}
    merged.pop("inherits", None)
    return merged


def color_distance(a: str, b: str) -> float:
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(hex_to_rgb(a), hex_to_rgb(b))))


def pick_filament(idx: dict, color: str, trays: list[dict]):
    """The loaded tray nearest in color (its material's H3C profile), or PLA Basic in that color."""
    best = None
    for t in trays:
        tc = t.get("color")
        if not tc:
            continue
        d = color_distance(color, tc)
        if best is None or d < best[0]:
            best = (d, t)
    if best is not None and best[0] < 120:
        t = best[1]
        profile = None
        fid = t.get("profile")
        if fid:
            for name, d in idx.items():
                if d.get("filament_id") == fid and name.endswith(PRINTER_SUFFIX):
                    profile = name
                    break
        return {"profile": profile or DEFAULT_FILAMENT, "slot": t.get("slot"), "material": t.get("material"),
                "trayColor": t.get("color")}
    return {"profile": DEFAULT_FILAMENT, "slot": None, "material": "PLA", "trayColor": None}


def cube_stl(path: Path) -> None:
    v = [(0, 0, 0), (20, 0, 0), (20, 20, 0), (0, 20, 0), (0, 0, 20), (20, 0, 20), (20, 20, 20), (0, 20, 20)]
    f = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]
    with open(path, "wb") as o:
        o.write(b"\0" * 80 + struct.pack("<I", len(f)))
        for t in f:
            o.write(struct.pack("<3f", 0, 0, 0) + b"".join(struct.pack("<3f", *v[i]) for i in t) + b"\0\0")


def settle(project: Path, ready: Path, trays: list[dict], prof: Path) -> list[dict]:
    """Writes `ready`: the project with the H3C machine, process and filament settings (each color on the loaded
    filament nearest to it) in Metadata/project_settings.config, so Bambu Studio loads it as a whole project rather
    than geometry only. Answers the filaments chosen."""
    preview = json.loads((project.parent / "preview.json").read_text())
    palette = [{"color": p["color"], "filament": p["filament"]} for p in preview["parts"][:MAX_FILAMENTS]]
    machines, processes, filaments = index_profiles("machine"), index_profiles("process"), index_profiles("filament")
    prof.mkdir(parents=True, exist_ok=True)
    m = resolve(machines, MACHINE)
    p = resolve(processes, PROCESS)
    p["curr_bed_type"] = BED
    m["from"] = p["from"] = "system"
    (prof / "machine.json").write_text(json.dumps(m))
    (prof / "process.json").write_text(json.dumps(p))
    chosen = []
    files = []
    for e in sorted(palette, key=lambda e: e["filament"]):
        pick = pick_filament(filaments, e["color"], trays)
        f = resolve(filaments, pick["profile"])
        f["filament_colour"] = [e["color"]]
        f["from"] = "system"
        fp = prof / f"filament{e['filament']}.json"
        fp.write_text(json.dumps(f))
        files.append(str(fp))
        chosen.append({**pick, "color": e["color"], "filament": e["filament"]})
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        cube_stl(tmp / "cube.stl")
        r = subprocess.run([STUDIO, "--allow-mix-temp", "--load-settings", f"{prof}/machine.json;{prof}/process.json",
                            "--load-filaments", ";".join(files), "--slice", "0", "--outputdir", str(tmp),
                            "--export-3mf", "template.3mf", str(tmp / "cube.stl")], capture_output=True, text=True, timeout=600)
        tpl = tmp / "template.3mf"
        if not tpl.exists():
            fail("Bambu Studio could not prepare the H3C settings", log=(r.stdout + r.stderr)[-3000:])
        with zipfile.ZipFile(tpl) as z:
            settings = json.loads(z.read("Metadata/project_settings.config"))
        settings["curr_bed_type"] = BED
        tmp_ready = ready.with_suffix(".tmp")
        with zipfile.ZipFile(project) as src, zipfile.ZipFile(tmp_ready, "w", zipfile.ZIP_DEFLATED) as dst:
            count = len(ET.fromstring(src.read('Metadata/model_settings.config')).findall('plate'))
            for key in ('wipe_tower_x', 'wipe_tower_y'):
                if count > 1 and settings.get(key):
                    settings[key] = settings[key][:1] * count
            for item in src.infolist():
                if item.filename != "Metadata/project_settings.config":
                    dst.writestr(item, src.read(item.filename))
            dst.writestr("Metadata/project_settings.config", json.dumps(settings, indent=1))
        tmp_ready.replace(ready)
    return chosen


def cmd_settle(a) -> None:
    project = Path(a.project).resolve()
    ready = Path(a.out).resolve()
    ready.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as prof:
        chosen = settle(project, ready, json.loads(a.trays or "[]"), Path(prof))
    out({"ok": True, "project": str(ready), "filaments": chosen})


def cmd_slice(a) -> None:
    project = Path(a.project).resolve()
    outdir = Path(a.out).resolve()
    if outdir.exists():
        shutil.rmtree(outdir)
    outdir.mkdir(parents=True)
    ready = outdir / "project_h3c.3mf"
    chosen = settle(project, ready, json.loads(a.trays or "[]"), outdir / "profiles")
    sliced = outdir / "sliced"
    sliced.mkdir()
    r = subprocess.run([STUDIO, "--allow-mix-temp", "--slice", "0", "--outputdir", str(sliced), "--export-3mf",
                        "sliced.gcode.3mf", str(ready)], capture_output=True, text=True, timeout=1800)
    (sliced / "log.txt").write_text((r.stdout or "") + (r.stderr or ""))
    result = {}
    if (sliced / "result.json").exists():
        result = json.loads((sliced / "result.json").read_text())
    gcodes = sorted(sliced.glob("plate_*.gcode"))
    if result.get("return_code", -1) != 0 or not gcodes:
        fail("Slicing failed: " + str(result.get("error_string") or "no G-code"), log=((r.stdout or "") + (r.stderr or ""))[-3000:],
             project=str(ready))
    with zipfile.ZipFile(ready) as z:
        count = len(ET.fromstring(z.read('Metadata/model_settings.config')).findall('plate'))
    if len(gcodes) != count:
        fail(f'Expected {count} plates, but Bambu Studio sliced {len(gcodes)}', project=str(ready))
    weights, lengths, layers, times = [], [], [], []
    for gcode in gcodes:
        with gcode.open(errors='ignore') as f:
            head = f.read(200000)

        def find(pattern):
            mm = re.search(pattern, head)
            return mm.group(1).strip() if mm else None

        for values, unit in [(weights, r'weight \[g\]'), (lengths, r'length \[mm\]')]:
            row = find(r'; total filament ' + unit + r' : (.*)') or ''
            for i, val in enumerate(row.split(',')):
                if val.strip():
                    if len(values) <= i:
                        values.extend([0.] * (i+1-len(values)))
                    values[i] += float(val)
        layers.append(int(find(r'; total layer number: (\d+)') or 0))
        times.append(find(r'; total estimated time: (.*)') or find(r'model printing time: ([^;]*)'))
    grams, meters = weights, lengths
    layers = sum(layers)
    time = times[0]
    if len(times) > 1:
        units = {'d':86400, 'h':3600, 'm':60, 's':1}
        secs = sum(int(n)*units[u] for t in times for n,u in re.findall(r'(\d+)\s*([dhms])', t or ''))
        time = f'{secs//3600}h {secs//60%60}m {secs%60}s' if secs and all(times) else None
    for c in chosen:
        i = c["filament"] - 1
        c["grams"] = round(grams[i], 2) if i < len(grams) else None
        c["meters"] = round(meters[i] / 1000, 2) if i < len(meters) else None
    used = [c for c in chosen if c.get("grams")]
    out({"ok": True, "time": time, "layers": int(layers) if layers else None,
         "grams": round(sum(grams), 2) if grams else None, "filaments": used or chosen,
         "project": str(ready), "gcode3mf": str(sliced / "sliced.gcode.3mf"),
         "warnings": [w for w in re.findall(r"\[warning\][^\n]*", (r.stdout or "") + (r.stderr or ""), re.I)][:10]})


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("--scad", required=True)
    r.add_argument("--values", default="{}")
    r.add_argument("--out", required=True)
    r.add_argument("--name")
    i = sub.add_parser("import")
    i.add_argument("--file", required=True)
    i.add_argument("--out", required=True)
    i.add_argument("--name")
    p = sub.add_parser("picture")
    p.add_argument("--scad", required=True)
    p.add_argument("--values", default="{}")
    p.add_argument("--out", required=True)
    p.add_argument("--view", default="iso")
    p.add_argument("--size", default="900,700")
    s = sub.add_parser("slice")
    s.add_argument("--project", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--trays", default="[]")
    t = sub.add_parser("settle")
    t.add_argument("--project", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--trays", default="[]")
    a = ap.parse_args()
    try:
        {"render": cmd_render, "import": cmd_import, "picture": cmd_picture, "slice": cmd_slice, "settle": cmd_settle}[a.cmd](a)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - one JSON answer whatever happens
        fail(f"{type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
