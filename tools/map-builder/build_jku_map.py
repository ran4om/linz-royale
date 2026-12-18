#!/usr/bin/env python3
"""Deterministic, pure-Python JKU Linz campus builder.

Inputs (cached, no network needed):
  tools/map-builder/jku_osm.json   OSM buildings + water (Overpass dump, version 2)
  tools/map-builder/jku_ortho.jpg  basemap.at orthophoto covering BBOX exactly

Outputs:
  public/assets/map/jku-campus.glb  architecture + ground (embedded PBR textures)
  public/assets/map/jku-nav.json    NavData (src/shared/types.ts)

Architecture pipeline:
  * every footprint is cleaned and ear-clipped (holes supported via bridging) and
    the triangulation is verified against the polygon area -> roofs sit flush;
  * flat campus roofs get a mitred parapet/cornice ring, gravel or sedum membrane
    and plant (penthouses, HVAC, skylights) placed strictly inside the footprint;
  * gabled/hipped residential roofs are exact piecewise-planar surfaces over the
    footprint (triangles split along ridge/hip lines; walls follow the eaves);
  * facades use metre-true UVs snapped to whole bays and whole storeys.
"""
from __future__ import annotations

import io
import json
import math
import random
import struct
import sys
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
OUT = ROOT / 'public/assets/map'
CACHE = HERE / 'jku_osm.json'
ORTHO = HERE / 'jku_ortho.jpg'

ORIGIN = {'lat': 48.3364, 'lon': 14.3212}
BBOX = (48.3338, 14.3160, 48.3392, 14.3268)  # south, west, north, east (= orthophoto extent)

EPS = 1e-9


def project(lat: float, lon: float) -> tuple[float, float]:
    return ((lon - ORIGIN['lon']) * 111320 * math.cos(math.radians(ORIGIN['lat'])),
            -(lat - ORIGIN['lat']) * 110540)


# Orthophoto footprint in world metres (north-west .. south-east corner).
OX0, OZ0 = project(BBOX[2], BBOX[1])
OX1, OZ1 = project(BBOX[0], BBOX[3])
BOUNDS = {'minX': math.ceil(OX0 + 5), 'maxX': math.floor(OX1 - 5),
          'minZ': math.ceil(OZ0 + 5), 'maxZ': math.floor(OZ1 - 5)}

CAMPUS_F = 3.4      # storey height, campus buildings
RESI_F = 3.0        # storey height, residential
WALL_BASE = -0.4    # walls sink below the ground plane (no light leaks)
WATER_Y = -0.05
POND_DEPTH = -1.3


# ════════════════════════════════════════════════════════════════ data in

def request_bytes(url: str, timeout: float = 6) -> bytes:
    req = urllib.request.Request(url, headers={'User-Agent': 'campus-map-builder/4.0'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def fetch_osm() -> dict:
    if CACHE.exists():
        d = json.loads(CACHE.read_text())
        if d.get('version') == 2 and d.get('elements'):
            return d
    south, west, north, east = BBOX
    q = (f'[out:json][timeout:30];(way[building]({south},{west},{north},{east});'
         f'way[natural=water]({south},{west},{north},{east});way[water]({south},{west},{north},{east}););out geom;')
    for ep in ('https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'):
        try:
            d = json.loads(request_bytes(ep + '?' + urllib.parse.urlencode({'data': q}), 20))
            if d.get('elements'):
                d = {'version': 2, 'source': 'overpass', 'origin': ORIGIN, 'elements': d['elements']}
                CACHE.write_text(json.dumps(d))
                return d
        except Exception:
            pass
    sys.exit('No cached OSM data and Overpass unreachable.')


# ════════════════════════════════════════════════════════════════ 2D geometry

def signed_area(p) -> float:
    return 0.5 * sum(p[i][0] * p[(i + 1) % len(p)][1] - p[(i + 1) % len(p)][0] * p[i][1] for i in range(len(p)))


def centroid(p) -> tuple[float, float]:
    a = signed_area(p)
    if abs(a) < 1e-9:
        return (sum(q[0] for q in p) / len(p), sum(q[1] for q in p) / len(p))
    cx = cz = 0.0
    for i in range(len(p)):
        x0, z0 = p[i]
        x1, z1 = p[(i + 1) % len(p)]
        c = x0 * z1 - x1 * z0
        cx += (x0 + x1) * c
        cz += (z0 + z1) * c
    return (cx / (6 * a), cz / (6 * a))


def orient(a, b, c) -> float:
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])


def clean_polygon(points, min_area: float = 4.0):
    """Dedupe, drop collinear/spike vertices, force CCW (positive signed area)."""
    out = []
    for q in points:
        p = (float(q[0]), float(q[1]))
        if not out or math.dist(p, out[-1]) > 0.02:
            out.append(p)
    while len(out) > 1 and math.dist(out[0], out[-1]) <= 0.02:
        out.pop()
    changed = True
    while changed and len(out) >= 3:
        changed = False
        for i in range(len(out)):
            a, p, b = out[i - 1], out[i], out[(i + 1) % len(out)]
            la, lb = math.dist(a, p), math.dist(p, b)
            if la < 0.02 or lb < 0.02 or abs(orient(a, p, b)) / (la * lb) < 2e-3:
                out.pop(i)
                changed = True
                break
    if len(out) < 3 or abs(signed_area(out)) < min_area:
        return None
    if signed_area(out) < 0:
        out.reverse()
    return out


def segments_cross(a, b, c, d) -> bool:
    """Proper or touching intersection of segments ab and cd."""
    d1, d2, d3, d4 = orient(c, d, a), orient(c, d, b), orient(a, b, c), orient(a, b, d)
    if ((d1 > EPS and d2 < -EPS) or (d1 < -EPS and d2 > EPS)) and ((d3 > EPS and d4 < -EPS) or (d3 < -EPS and d4 > EPS)):
        return True

    def on(p, q, r):
        return abs(orient(p, q, r)) <= EPS and min(p[0], r[0]) - EPS <= q[0] <= max(p[0], r[0]) + EPS and min(p[1], r[1]) - EPS <= q[1] <= max(p[1], r[1]) + EPS
    return on(c, a, d) or on(c, b, d) or on(a, c, b) or on(a, d, b)


def self_intersecting(p) -> bool:
    n = len(p)
    for i in range(n):
        a, b = p[i], p[(i + 1) % n]
        for j in range(i + 1, n):
            if j == i or (j + 1) % n == i or (i + 1) % n == j:
                continue
            if segments_cross(a, b, p[j], p[(j + 1) % n]):
                return True
    return False


def point_in_polygon(x: float, z: float, p) -> bool:
    inside = False
    j = len(p) - 1
    for i in range(len(p)):
        xi, zi = p[i]
        xj, zj = p[j]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi:
            inside = not inside
        j = i
    return inside


def distance_to_poly(x: float, z: float, p) -> float:
    best = 1e18
    for i in range(len(p)):
        ax, az = p[i]
        bx, bz = p[(i + 1) % len(p)]
        dx, dz = bx - ax, bz - az
        t = max(0.0, min(1.0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz or 1e-12)))
        best = min(best, math.hypot(x - (ax + t * dx), z - (az + t * dz)))
    return best


def convex_hull(pts):
    pts = sorted(set(pts))
    if len(pts) <= 2:
        return pts
    lo, hi = [], []
    for p in pts:
        while len(lo) >= 2 and orient(lo[-2], lo[-1], p) <= 0:
            lo.pop()
        lo.append(p)
    for p in reversed(pts):
        while len(hi) >= 2 and orient(hi[-2], hi[-1], p) <= 0:
            hi.pop()
        hi.append(p)
    return lo[:-1] + hi[:-1]


def oriented_box(p):
    """Minimum-area oriented rectangle: centre, unit long axis u, unit short axis v, L, W."""
    hull = convex_hull(p)
    best = None
    for i in range(len(hull)):
        a, b = hull[i], hull[(i + 1) % len(hull)]
        ln = math.dist(a, b)
        if ln < 1e-6:
            continue
        u = ((b[0] - a[0]) / ln, (b[1] - a[1]) / ln)
        v = (-u[1], u[0])
        pu = [q[0] * u[0] + q[1] * u[1] for q in hull]
        pv = [q[0] * v[0] + q[1] * v[1] for q in hull]
        area = (max(pu) - min(pu)) * (max(pv) - min(pv))
        if best is None or area < best[0] - 1e-9:
            best = (area, u, v, min(pu), max(pu), min(pv), max(pv))
    _, u, v, u0, u1, v0, v1 = best
    cu, cv = (u0 + u1) / 2, (v0 + v1) / 2
    c = (u[0] * cu + v[0] * cv, u[1] * cu + v[1] * cv)
    L, W = u1 - u0, v1 - v0
    if W > L:
        u, v, L, W = v, (-v[0], -v[1]), W, L
        v = (-u[1], u[0])
    return c, u, v, L, W


def offset_polygon(p, d: float, max_miter: float = 2.6):
    """Mitred offset of a CCW polygon; d > 0 shrinks (inward). Returns None if invalid."""
    n = len(p)
    out = []
    for i in range(n):
        a, b, c = p[i - 1], p[i], p[(i + 1) % n]
        e0 = (b[0] - a[0], b[1] - a[1])
        e1 = (c[0] - b[0], c[1] - b[1])
        l0, l1 = math.hypot(*e0), math.hypot(*e1)
        n0 = (-e0[1] / l0, e0[0] / l0)
        n1 = (-e1[1] / l1, e1[0] / l1)
        m = (n0[0] + n1[0], n0[1] + n1[1])
        ml = math.hypot(*m)
        if ml < 1e-6:
            return None
        m = (m[0] / ml, m[1] / ml)
        k = m[0] * n0[0] + m[1] * n0[1]
        if k < 1e-3:
            return None
        length = d / k
        if abs(length) > max_miter * abs(d):
            return None
        out.append((b[0] + m[0] * length, b[1] + m[1] * length))
    if self_intersecting(out):
        return None
    a0, a1 = signed_area(p), signed_area(out)
    if a1 <= 0:
        return None
    if d > 0:
        if a1 >= a0 or not all(point_in_polygon(q[0], q[1], p) for q in out):
            return None
    else:
        if a1 <= a0 or not all(point_in_polygon(q[0], q[1], out) for q in p):
            return None
    return out


# ──────────────────────────────────────────────────────────────── triangulation

class TriangulationError(Exception):
    pass


def _point_in_tri(q, a, b, c) -> bool:
    return orient(a, b, q) >= -1e-9 and orient(b, c, q) >= -1e-9 and orient(c, a, q) >= -1e-9


def _same(a, b) -> bool:
    return abs(a[0] - b[0]) < 1e-9 and abs(a[1] - b[1]) < 1e-9


def ear_clip(p):
    """Ear clipping for a CCW simple (or weakly simple, i.e. bridged holes) polygon.

    Every ear is checked for (1) strict convexity, (2) no other vertex inside or on it
    (coincident bridge duplicates excluded), (3) its diagonal crossing no edge and
    (4) its centroid lying inside the remaining polygon. Among valid ears the
    best-shaped one (largest minimum angle) is clipped. Returns index triples.
    """
    n = len(p)
    if n < 3:
        return []
    idx = list(range(n))
    tris = []

    def min_angle(a, b, c):
        def ang(p0, p1, p2):
            v1 = (p1[0] - p0[0], p1[1] - p0[1])
            v2 = (p2[0] - p0[0], p2[1] - p0[1])
            l1, l2 = math.hypot(*v1), math.hypot(*v2)
            if l1 < 1e-12 or l2 < 1e-12:
                return 0.0
            return math.acos(max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2))))
        return min(ang(a, b, c), ang(b, c, a), ang(c, a, b))

    guard = 0
    while len(idx) > 3:
        guard += 1
        if guard > 4 * n * n:
            raise TriangulationError('ear clipping did not terminate')
        m = len(idx)
        poly_now = [p[i] for i in idx]
        best = None
        for k in range(m):
            ia, ib, ic = idx[k - 1], idx[k], idx[(k + 1) % m]
            a, b, c = p[ia], p[ib], p[ic]
            if orient(a, b, c) <= 1e-9:
                continue
            bad = False
            for j in idx:
                if j in (ia, ib, ic):
                    continue
                q = p[j]
                if _same(q, a) or _same(q, b) or _same(q, c):
                    continue
                if _point_in_tri(q, a, b, c):
                    bad = True
                    break
            if bad:
                continue
            for e in range(m):
                s0, s1 = poly_now[e], poly_now[(e + 1) % m]
                if _same(s0, a) or _same(s0, c) or _same(s1, a) or _same(s1, c):
                    continue
                if segments_cross(a, c, s0, s1):
                    bad = True
                    break
            if bad:
                continue
            g = ((a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3)
            if not point_in_polygon(g[0], g[1], poly_now):
                continue
            q = min_angle(a, b, c)
            if best is None or q > best[0]:
                best = (q, k)
        if best is None:
            # degenerate (collinear) vertex: drop it without emitting a triangle
            for k in range(m):
                ia, ib, ic = idx[k - 1], idx[k], idx[(k + 1) % m]
                if abs(orient(p[ia], p[ib], p[ic])) <= 1e-9:
                    idx.pop(k)
                    break
            else:
                raise TriangulationError('no valid ear')
            continue
        k = best[1]
        tris.append((idx[k - 1], idx[k], idx[(k + 1) % m]))
        idx.pop(k)
    if orient(p[idx[0]], p[idx[1]], p[idx[2]]) > 1e-9:
        tris.append(tuple(idx))
    return tris


def bridge_holes(outer, holes):
    """Merge CW holes into a CCW outer ring via horizontal bridges (earcut-style)."""
    poly = list(outer)
    for hole in sorted(holes, key=lambda h: -max(q[0] for q in h)):
        h = list(hole)
        if signed_area(h) > 0:
            h.reverse()
        mi = max(range(len(h)), key=lambda i: (h[i][0], -h[i][1]))
        M = h[mi]
        best = None
        for e in range(len(poly)):
            a, b = poly[e], poly[(e + 1) % len(poly)]
            if (a[1] > M[1]) == (b[1] > M[1]) or abs(b[1] - a[1]) < 1e-12:
                continue
            t = (M[1] - a[1]) / (b[1] - a[1])
            x = a[0] + t * (b[0] - a[0])
            if x <= M[0] + 1e-9:
                continue
            if best is None or x < best[0]:
                best = (x, e, t)
        if best is None:
            raise TriangulationError('hole bridge failed')
        x, e, t = best
        I = (x, M[1])
        ring = h[mi:] + h[:mi]
        poly = poly[:e + 1] + [I] + ring + [M, I] + poly[e + 1:]
    return poly


def triangulate(p, holes=()):
    """Returns (vertices, triangles); verifies area conservation."""
    verts = bridge_holes(p, holes) if holes else list(p)
    tris = ear_clip(verts)
    want = signed_area(p) - sum(abs(signed_area(h)) for h in holes)
    got = sum(orient(verts[a], verts[b], verts[c]) / 2 for a, b, c in tris)
    if abs(got - want) > max(0.01, 0.002 * abs(want)):
        raise TriangulationError(f'area mismatch {got:.3f} vs {want:.3f}')
    if any(orient(verts[a], verts[b], verts[c]) <= 0 for a, b, c in tris):
        raise TriangulationError('inverted triangle')
    return verts, tris


def split_convex(poly, n, k):
    """Split a convex polygon by the line dot(p, n) = k. Returns pieces (lists)."""
    s = [q[0] * n[0] + q[1] * n[1] - k for q in poly]
    if all(v >= -1e-9 for v in s) or all(v <= 1e-9 for v in s):
        return [poly]
    pos, neg = [], []
    m = len(poly)
    for i in range(m):
        a, b = poly[i], poly[(i + 1) % m]
        sa, sb = s[i], s[(i + 1) % m]
        if sa >= -1e-9:
            pos.append(a)
        if sa <= 1e-9:
            neg.append(a)
        if (sa > 1e-9 and sb < -1e-9) or (sa < -1e-9 and sb > 1e-9):
            t = sa / (sa - sb)
            x = (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
            pos.append(x)
            neg.append(x)
    return [q for q in (pos, neg) if len(q) >= 3 and abs(signed_area(q)) > 1e-8]


# ════════════════════════════════════════════════════════════════ dataset

POND_TRACE = [  # JKU Teich traced from the orthophoto (world metres), incl. the wooded island
    (-197, -112), (-190, -114), (-160, -111), (-140, -104), (-120, -101), (-80, -101), (-60, -102),
    (-48, -98), (-46, -70), (-48, -45), (-50, -33), (-75, -34), (-100, -36), (-125, -38),
    (-130, -39), (-130, -47), (-118, -47), (-107, -54), (-104, -68), (-107, -82), (-116, -88),
    (-125, -83), (-128, -68), (-128, -54), (-134, -47), (-134, -40), (-150, -44), (-175, -48),
    (-190, -52), (-197, -58),
]

LANDMARK_SPECS = [  # id, display name (kept stable for NPC/HUD), OSM name match
    ('science-park-1', 'Science Park 1', 'science park 1'),
    ('science-park-2', 'Science Park 2', 'science park 2'),
    ('science-park-3', 'Science Park 3', 'science park 3'),
    ('science-park-4', 'Science Park 4', 'science park 4'),
    ('science-park-5', 'Science Park 5', 'science park 5'),
    ('kepler-building', 'Kepler Gebäude', 'keplergebäude'),
    ('tnf-tower', 'TNF Turm', 'tnf-turm'),
    ('learning-center', 'Learning Center / Library', 'hauptbibliothek'),
    ('mensa', 'Mensa', 'uni-center (mensa)'),
    ('kepler-hall', 'Kepler Hall', 'kepler hall'),
    ('juridicum', 'Juridicum', 'juridicum'),
    ('schloss-auhof', 'Schloss Auhof', 'schloss auhof'),
]

PLASTER_NAMES = ('mensa', 'kepler hall', 'technikum', 'house of schools', 'teichwerk', 'hörsaal')
STUCCO_TINTS = {
    'stucco_cream': (1.00, 0.95, 0.84), 'stucco_sand': (0.96, 0.88, 0.74),
    'stucco_ochre': (0.97, 0.82, 0.58), 'stucco_white': (1.00, 0.99, 0.96),
    'stucco_grey': (0.86, 0.86, 0.84),
}


def stable_hash(s: str) -> int:
    h = 2166136261
    for ch in s.encode():
        h = ((h ^ ch) * 16777619) & 0xFFFFFFFF
    return h


def classify(tags: dict, name: str, wid: int) -> dict:
    kind = tags.get('building', 'yes')
    lname = name.lower()

    def num(key, default):
        try:
            return float(str(tags.get(key, '')).split(';')[0])
        except ValueError:
            return default

    campus = kind in ('university', 'school', 'office', 'retail') or 'jku' in lname or lname.startswith('science park')
    if kind == 'yes' and 'teichwerk' in lname:
        campus = True
    default_levels = {'university': 3, 'apartments': 3, 'dormitory': 4, 'house': 2, 'office': 3, 'school': 2,
                      'retail': 1, 'garage': 1, 'garages': 1, 'cabin': 1, 'service': 1, 'kiosk': 1,
                      'allotment_house': 1}.get(kind, 2 if not campus else 3)
    levels = max(1, int(round(num('building:levels', default_levels))))
    if kind in ('garage', 'garages', 'cabin', 'service', 'kiosk', 'allotment_house'):
        facade, F = 'utility', 3.0
    elif 'science park' in lname:
        facade, F = 'science', CAMPUS_F
    elif 'schloss' in lname:
        facade, F = 'stucco_ochre', 3.6
    elif campus and any(k in lname for k in PLASTER_NAMES):
        facade, F = 'plaster', CAMPUS_F
    elif campus:
        facade, F = 'concrete', CAMPUS_F
    else:
        facade = list(STUCCO_TINTS)[stable_hash(str(wid)) % len(STUCCO_TINTS)]
        if kind == 'dormitory':
            facade = 'stucco_white' if stable_hash(str(wid)) % 2 else 'stucco_cream'
        F = RESI_F
    shape = (tags.get('roof:shape') or '').lower()
    if not shape:
        shape = 'gabled' if kind in ('house', 'garage', 'cabin', 'allotment_house') else 'flat'
    roof = 'flat'
    if shape in ('gabled', 'side_hipped', 'half-hipped', 'gambrel', 'saltbox'):
        roof = 'gabled'
    elif shape in ('hipped', 'pyramidal', 'mansard'):
        roof = 'hipped'
    return {'kind': kind, 'campus': campus, 'levels': levels, 'F': F, 'facade': facade, 'roof': roof,
            'mansard': shape == 'mansard'}


def build_dataset(osm: dict) -> dict:
    buildings, canopies, water = [], [], []
    for e in osm.get('elements', []):
        tags, geom = e.get('tags', {}), e.get('geometry', [])
        if len(geom) < 3:
            continue
        poly = clean_polygon([project(float(q['lat']), float(q['lon'])) for q in geom])
        if not poly or self_intersecting(poly):
            continue
        cx, cz = centroid(poly)
        if not (OX0 <= cx <= OX1 and OZ0 <= cz <= OZ1):
            continue
        name = tags.get('name') or tags.get('name:de') or tags.get('name:en') or ''
        b = tags.get('building')
        if b and b != 'bridge':
            info = classify(tags, name, e['id'])
            item = {'id': f"bldg_{e['id']}", 'osm': e['id'], 'name': name or 'Campus building' if info['campus'] else name or 'Residential building',
                    'polygon': poly, **info}
            if b == 'roof':
                item['height'] = max(3.4, info['levels'] * 3.4 if tags.get('building:levels') else 3.6)
                canopies.append(item)
            else:
                buildings.append(item)
        is_water = tags.get('natural') == 'water' or tags.get('water') or tags.get('landuse') == 'basin'
        if is_water and not b:
            inside = all(OX0 + 2 < q[0] < OX1 - 2 and OZ0 + 2 < q[1] < OZ1 - 2 for q in poly)
            if inside:
                label = 'Retention Basin' if tags.get('intermittent') == 'yes' else 'Pond'
                water.append({'id': f"water_{e['id']}", 'name': tags.get('name', label), 'polygon': poly})
    pond = clean_polygon(POND_TRACE)
    assert pond and not self_intersecting(pond), 'pond trace invalid'
    water.insert(0, {'id': 'jku-teich', 'name': 'JKU Teich', 'polygon': pond})
    # drop any water body that overlaps another (ground holes must be disjoint)
    kept = []
    for w in water:
        if any(any(point_in_polygon(q[0], q[1], k['polygon']) for q in w['polygon']) or
               any(point_in_polygon(q[0], q[1], w['polygon']) for q in k['polygon']) for k in kept):
            continue
        kept.append(w)
    return {'buildings': buildings, 'canopies': canopies, 'water': kept}


# ──────────────────────────────────────────────────────────────── colliders

def strip_boxes(poly, step: float = 1.5):
    """Approximate a footprint by AABBs (z-strips of x-intervals), merged vertically."""
    xs = [q[0] for q in poly]
    zs = [q[1] for q in poly]
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    if abs(signed_area(poly)) >= 0.9 * (x1 - x0) * (z1 - z0):
        return [(x0, x1, z0, z1)]
    n = max(1, math.ceil((z1 - z0) / step))
    h = (z1 - z0) / n
    boxes, open_boxes = [], []
    for s in range(n):
        za, zb = z0 + s * h, z0 + (s + 1) * h
        samples = [za + 1e-4, (za + zb) / 2, zb - 1e-4] + [q[1] for q in poly if za < q[1] < zb]
        ivs = []
        for z in samples:
            cr = sorted(poly[i][0] + (z - poly[i][1]) * (poly[(i + 1) % len(poly)][0] - poly[i][0]) /
                        (poly[(i + 1) % len(poly)][1] - poly[i][1])
                        for i in range(len(poly)) if (poly[i][1] > z) != (poly[(i + 1) % len(poly)][1] > z))
            ivs += [(cr[j], cr[j + 1]) for j in range(0, len(cr) - 1, 2)]
        ivs.sort()
        merged = []
        for a, b in ivs:
            if merged and a <= merged[-1][1] + 1e-6:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        nxt = []
        for a, b in merged:
            match = next((ob for ob in open_boxes if abs(ob[0] - a) < 0.3 and abs(ob[1] - b) < 0.3), None)
            if match:
                open_boxes.remove(match)
                nxt.append([min(match[0], a), max(match[1], b), match[2], zb])
            else:
                nxt.append([a, b, za, zb])
        boxes += open_boxes
        open_boxes = nxt
    boxes += open_boxes
    return [tuple(b) for b in boxes]


def r2(v: float) -> float:
    return round(v, 2)


def build_nav(data: dict) -> dict:
    blds = data['buildings']
    waters = data['water']
    colliders = []
    for b in blds:
        # every strip carries the full footprint so the HUD minimap draws one clean outline
        poly = [[round(q[0], 1), round(q[1], 1)] for q in b['polygon']]
        boxes = strip_boxes(b['polygon'], step=2.0)
        for i, (x0, x1, z0, z1) in enumerate(boxes):
            colliders.append({'id': b['id'] if i == 0 else f"{b['id']}#{i}", 'kind': 'building', 'name': b['name'],
                              'minX': r2(x0), 'maxX': r2(x1), 'minY': 0, 'maxY': r2(b['top']),
                              'minZ': r2(z0), 'maxZ': r2(z1), 'polygon': poly})
    water_zones = [{'id': w['id'], 'name': w['name'], 'polygon': [[r2(q[0]), r2(q[1])] for q in w['polygon']], 'y': WATER_Y}
                   for w in waters]

    def clearance_ok(x, z, c=3.0, wc=2.0):
        if not (BOUNDS['minX'] + 8 < x < BOUNDS['maxX'] - 8 and BOUNDS['minZ'] + 8 < z < BOUNDS['maxZ'] - 8):
            return False
        for b in blds:
            bb = b['bbox']
            if bb[0] - c <= x <= bb[1] + c and bb[2] - c <= z <= bb[3] + c:
                if point_in_polygon(x, z, b['polygon']) or distance_to_poly(x, z, b['polygon']) < c:
                    return False
        for w in waters:
            if point_in_polygon(x, z, w['polygon']) or distance_to_poly(x, z, w['polygon']) < wc:
                return False
        return True

    def nearest_safe(tx, tz, c=3.0):
        for r in np.arange(0, 120, 1.0):
            steps = max(1, int(2 * math.pi * r / 1.5))
            for k in range(steps):
                a = 2 * math.pi * k / steps
                x, z = round(tx + r * math.cos(a), 1), round(tz + r * math.sin(a), 1)
                if clearance_ok(x, z, c):
                    return (x, z)
        raise RuntimeError(f'no safe point near {tx},{tz}')

    by_name = {}
    for b in blds:
        by_name.setdefault(b['name'].lower(), b)
    landmarks = []
    for lid, display, match in LANDMARK_SPECS:
        b = next((v for k, v in by_name.items() if k.startswith(match)), None)
        if not b:
            continue
        cx, cz = centroid(b['polygon'])
        radius = max(18.0, min(60.0, max(math.dist((cx, cz), q) for q in b['polygon'])))
        landmarks.append({'id': lid, 'name': display, 'x': r2(cx), 'y': 0, 'z': r2(cz), 'radius': r2(radius), '_b': b})
    pc = centroid(waters[0]['polygon'])
    landmarks.append({'id': 'jku-teich', 'name': 'JKU Teich', 'x': r2(pc[0]), 'y': 0, 'z': r2(pc[1]), 'radius': 48.0})
    lm = {l['id']: l for l in landmarks}

    def near_landmark(x, z):
        return min(landmarks, key=lambda l: (l['x'] - x) ** 2 + (l['z'] - z) ** 2)['name']

    # candidates on a 6 m grid, then farthest-point sampling (deterministic)
    cands = [(x, z) for z in range(BOUNDS['minZ'] + 10, BOUNDS['maxZ'] - 9, 6)
             for x in range(BOUNDS['minX'] + 10, BOUNDS['maxX'] - 9, 6) if clearance_ok(x, z)]

    def fps(seed_pts, pool, count):
        chosen = list(seed_pts)
        dist = [min(((x - a) ** 2 + (z - b) ** 2) for a, b in chosen) if chosen else 1e18 for x, z in pool]
        while len(chosen) < count and pool:
            i = max(range(len(pool)), key=lambda j: dist[j])
            chosen.append(pool[i])
            px, pz = pool[i]
            dist = [min(d, (x - px) ** 2 + (z - pz) ** 2) for d, (x, z) in zip(dist, pool)]
        return chosen

    seeds = []
    for l in landmarks:
        q = nearest_safe(l['x'], l['z'] + l['radius'] * 0.2)
        if q not in seeds:
            seeds.append(q)
    spawn_xy = fps(seeds[:10], cands, 32)
    spawn_points = [{'x': x, 'y': 0, 'z': z, 'landmark': near_landmark(x, z)} for x, z in spawn_xy]

    # loot: mostly hugging campus walls (3.5–9 m out), some in open ground
    campus = [b for b in blds if b['campus']]
    near = [(x, z) for x, z in ((x + 0.0, z + 0.0) for z in range(BOUNDS['minZ'] + 10, BOUNDS['maxZ'] - 9, 4)
                                for x in range(BOUNDS['minX'] + 10, BOUNDS['maxX'] - 9, 4))
            if any(b['bbox'][0] - 9 <= x <= b['bbox'][1] + 9 and b['bbox'][2] - 9 <= z <= b['bbox'][3] + 9 and
                   not point_in_polygon(x, z, b['polygon']) and 3.5 <= distance_to_poly(x, z, b['polygon']) <= 9 for b in campus)
            and clearance_ok(x, z, 3.0)]
    loot_xy = fps([], near, 56)
    loot_xy = fps(loot_xy, [q for q in cands if q not in loot_xy], 72)
    rng = random.Random(1966)
    tiers = []
    for _ in loot_xy:
        r = rng.random()
        tiers.append('common' if r < 0.5 else 'rare' if r < 0.8 else 'epic' if r < 0.95 else 'legendary')
    loot = [{'x': x, 'y': 0, 'z': z, 'tier': t} for (x, z), t in zip(loot_xy, tiers)]

    def toward(l, target, dist):
        bx, bz = l['x'], l['z']
        dx, dz = target[0] - bx, target[1] - bz
        d = math.hypot(dx, dz) or 1
        return bx + dx / d * dist, bz + dz / d * dist

    def facing_spot(lid, target, c=3.0):
        l = lm[lid]
        b = l['_b']
        tx, tz = toward(l, target, l['radius'])
        # walk back toward the building until just outside its wall
        for t in np.linspace(0, 1, 60):
            x = tx + (l['x'] - tx) * t
            z = tz + (l['z'] - tz) * t
            if point_in_polygon(x, z, b['polygon']) or distance_to_poly(x, z, b['polygon']) < c + 2:
                return nearest_safe(x, z, c)
        return nearest_safe(tx, tz, c)

    pond_c = (lm['jku-teich']['x'], lm['jku-teich']['z'])
    teich_bank = nearest_safe(-92, -30, 2.5)
    hacks = [
        {'id': 'wifi_sp1', 'type': 'wifi_tower', 'name': 'SP1 Campus Wi-Fi Array', 'landmark': 'Science Park 1',
         **dict(zip(('x', 'z'), facing_spot('science-park-1', (lm['science-park-5']['x'], lm['science-park-5']['z']))))},
        {'id': 'wifi_pond', 'type': 'wifi_tower', 'name': 'Teich Sensor Array', 'landmark': 'JKU Teich',
         **dict(zip(('x', 'z'), nearest_safe(-165, -36, 2.5)))},
    ]
    for h in hacks:
        h['y'] = 0
    npcs = [
        {'id': 'prof_compiler', 'role': 'teacher', 'name': 'Prof. Dr. Compiler', 'landmark': 'Kepler Gebäude',
         **dict(zip(('x', 'z'), facing_spot('kepler-building', pond_c)))},
        {'id': 'mensa_sepp', 'role': 'teacher', 'name': 'Mensa Sepp', 'landmark': 'Mensa',
         **dict(zip(('x', 'z'), facing_spot('mensa', pond_c)))},
        {'id': 'sysadmin_heli', 'role': 'engineer', 'name': 'Sysadmin Heli', 'landmark': 'Learning Center / Library',
         **dict(zip(('x', 'z'), facing_spot('learning-center', pond_c)))},
        {'id': 'pond_dj', 'role': 'engineer', 'name': 'Pond DJ', 'landmark': 'JKU Teich',
         **dict(zip(('x', 'z'), teich_bank))},
    ]
    for npc in npcs:
        npc['y'] = 0
    for l in landmarks:
        l.pop('_b', None)
    order = lambda d, keys: {k: d[k] for k in keys if k in d}
    return {
        'origin': ORIGIN,
        'bounds': BOUNDS,
        'landmarks': landmarks,
        'colliders': colliders,
        'waterZones': water_zones,
        'spawnPoints': spawn_points,
        'lootSpawns': loot,
        'hackNodes': [order(h, ('id', 'type', 'name', 'x', 'y', 'z', 'landmark')) for h in hacks],
        'npcSpawns': [order(n, ('id', 'role', 'name', 'x', 'y', 'z', 'landmark')) for n in npcs],
        '_check': clearance_ok,
    }


# ════════════════════════════════════════════════════════════════ textures

def _noise(h, w, cy, cx, seed):
    """Seamlessly tiling value noise in [-1, 1]."""
    g = np.random.default_rng(seed).random((cy, cx)).astype(np.float32)
    big = np.tile(g, (3, 3))
    im = Image.fromarray(big).resize((3 * w, 3 * h), Image.BICUBIC)
    a = np.asarray(im, dtype=np.float32)[h:2 * h, w:2 * w]
    a = (a - a.mean()) / (a.std() * 2.5 + 1e-6)
    return np.clip(a, -1, 1)


def fbm(h, w, base, octaves, seed, aniso=(1, 1)):
    out = np.zeros((h, w), np.float32)
    amp, tot = 1.0, 0.0
    for o in range(octaves):
        c = base * 2 ** o
        out += amp * _noise(h, w, max(1, int(c * aniso[0])), max(1, int(c * aniso[1])), seed + o * 101)
        tot += amp
        amp *= 0.5
    return out / tot


def jpg(a, q=88):
    im = Image.fromarray((np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8))
    b = io.BytesIO()
    im.save(b, format='JPEG', quality=q, optimize=True, subsampling=0 if q >= 90 else 2)
    return b.getvalue()


def mr_png(rough, metal, size=512):
    h, w = rough.shape
    rgb = np.stack([np.ones_like(rough), rough, metal], -1)
    im = Image.fromarray((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8))
    if w > size:
        im = im.resize((size, size * h // w), Image.BOX)
    b = io.BytesIO()
    im.save(b, format='PNG', optimize=True)
    return b.getvalue()


class Canvas:
    def __init__(self, h, w, base, rough, metal=0.0):
        self.h, self.w = h, w
        self.c = np.empty((h, w, 3), np.float32)
        self.c[:] = base
        self.r = np.full((h, w), rough, np.float32)
        self.m = np.full((h, w), metal, np.float32)

    def rect(self, x0, y0, x1, y1, col=None, rough=None, metal=None, mul=None, alpha=1.0):
        x0, x1 = max(0, int(round(x0))), min(self.w, int(round(x1)))
        y0, y1 = max(0, int(round(y0))), min(self.h, int(round(y1)))
        if x1 <= x0 or y1 <= y0:
            return
        s = self.c[y0:y1, x0:x1]
        if col is not None:
            s[:] = s * (1 - alpha) + np.asarray(col, np.float32) * alpha
        if mul is not None:
            s *= mul
        if rough is not None:
            self.r[y0:y1, x0:x1] = rough
        if metal is not None:
            self.m[y0:y1, x0:x1] = metal

    def vgrad(self, x0, y0, x1, y1, a, b, power=1.0):
        """Multiply rows y0..y1 by a gradient a (top) -> b (bottom); rows wrap vertically."""
        y0i, y1i = int(y0), int(y1)
        n = y1i - y0i
        x0i, x1i = max(0, int(x0)), min(self.w, int(x1))
        if n <= 0 or x1i <= x0i:
            return
        t = np.linspace(0, 1, n, dtype=np.float32) ** power
        g = (a + (b - a) * t)[:, None, None]
        rows = np.arange(y0i, y1i) % self.h
        self.c[rows, x0i:x1i] *= g

    def hgrad(self, x0, y0, x1, y1, a, b):
        x0i, x1i = int(x0), int(x1)
        n = x1i - x0i
        y0i, y1i = max(0, int(y0)), min(self.h, int(y1))
        if n <= 0 or y1i <= y0i:
            return
        t = np.linspace(0, 1, n, dtype=np.float32)
        cols = np.arange(x0i, x1i)
        keep = (cols >= 0) & (cols < self.w)
        if not keep.any():
            return
        g = (a + (b - a) * t[keep])[None, :, None]
        self.c[y0i:y1i, cols[keep]] *= g


def glass_fill(cv: Canvas, x0, y0, x1, y1, base, sky, rng, refl):
    """Tinted architectural glass: sky reflection gradient + cloud reflection."""
    cv.rect(x0, y0, x1, y1, col=base, rough=0.06, metal=0.0)
    h = int(y1) - int(y0)
    if h <= 0:
        return
    t = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
    region = cv.c[int(y0):int(y1), int(x0):int(x1)]
    k = 0.8 + 0.7 * rng.random()
    region += np.asarray(sky, np.float32) * ((1 - t) ** 1.3 * 1.15 + 0.25) * k
    region += refl[int(y0):int(y1), int(x0):int(x1), None] * np.asarray(sky, np.float32) * 2.2
    w = int(x1) - int(x0)
    if w > 8 and rng.random() < 0.5:  # diagonal sheen streak
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        d = np.abs((xx - rng.uniform(0, w)) + (yy - h / 2) * 0.8)
        region += (np.exp(-(d / (w * 0.12)) ** 2) * 0.05)[..., None]


def blinds(cv: Canvas, x0, y0, x1, y1, col, depth):
    yb = y0 + (y1 - y0) * depth
    cv.rect(x0, y0, x1, yb, col=col, alpha=0.38)
    for y in range(int(y0) + 3, int(yb), 4):
        cv.rect(x0, y, x1, y + 1, mul=0.92)
    cv.rect(x0, yb - 2, x1, yb, mul=0.75)


def tex_science():
    """Caramel-style Science Park: brushed titanium-aluminium bands + dark ribbon glazing."""
    S, F, BAY = 1024, 256, 128
    rng = random.Random(11)
    cv = Canvas(S, S, (0.60, 0.605, 0.595), 0.34, 0.85)
    brush = fbm(S, S, 6, 3, 5, aniso=(64, 1)) * 0.035 + fbm(S, S, 64, 2, 9) * 0.012
    cv.c += brush[..., None]
    refl = fbm(S, S, 3, 3, 21) * 0.08
    for f in range(4):
        y = f * F
        for k in range(4):  # cladding panel tone per 256 px panel
            off = (f % 2) * 128
            tone = 1 + rng.uniform(-0.03, 0.03)
            cv.rect(k * 256 + off - 256, y + 158, k * 256 + off, y + 256, mul=tone)
            cv.rect(k * 256 + off, y + 158, k * 256 + off + 256, y + 256, mul=1 + rng.uniform(-0.03, 0.03))
            jx = k * 256 + off
            cv.rect(jx - 1, y + 160, jx + 1, y + 256, mul=0.72)
            cv.rect(jx + 1, y + 160, jx + 2, y + 256, mul=1.08)
        cv.rect(0, y + 206, S, y + 207, mul=0.84)
        cv.rect(0, y + 207, S, y + 208, mul=1.06)
        # ribbon window
        for b in range(8):
            x0, x1 = b * BAY + 4, (b + 1) * BAY - 3
            glass_fill(cv, x0, y + 14, x1, y + 158, (0.06, 0.085, 0.11), (0.13, 0.17, 0.21), rng, refl)
            cv.vgrad(x0, y + 14, x1, y + 34, 0.55, 1.0)  # interior ceiling depth
            if rng.random() < 0.35:
                lx = x0 + rng.randint(12, 60)
                cv.rect(lx, y + 18, lx + 40, y + 22, col=(0.55, 0.53, 0.47), alpha=0.6)
            if rng.random() < 0.3:
                blinds(cv, x0, y + 14, x1, y + 158, (0.52, 0.5, 0.46), rng.uniform(0.18, 0.7))
                glass_fill_overlay = refl[y + 14:y + 158, x0:x1, None] * 0.5
                cv.c[y + 14:y + 158, x0:x1] += glass_fill_overlay
        for b in range(9):  # steel mullions
            x = b * BAY
            cv.rect(x - 4, y + 12, x + 4, y + 160, col=(0.12, 0.125, 0.135), rough=0.4, metal=0.7)
            cv.rect(x - 4, y + 12, x - 3, y + 160, col=(0.36, 0.37, 0.38))
        cv.rect(0, y + 10, S, y + 14, col=(0.14, 0.145, 0.15), rough=0.4, metal=0.7)   # head
        cv.rect(0, y + 156, S, y + 160, col=(0.84, 0.85, 0.84), rough=0.3, metal=0.85)  # sill flashing
        cv.vgrad(0, y + 160, S, y + 172, 0.62, 1.0)                                      # sill shadow
        cv.rect(0, y + 0, S, y + 2, mul=1.06)
    return cv


def tex_concrete():
    """Warm precast concrete (#CFC9BE), pilaster fins, recessed tinted glass bays."""
    S, F, BAY = 1024, 256, 256
    rng = random.Random(23)
    cv = Canvas(S, S, (0.812, 0.788, 0.745), 0.88, 0.0)
    cv.c += (fbm(S, S, 128, 2, 31) * 0.03 + fbm(S, S, 6, 3, 37) * 0.035)[..., None]
    refl = fbm(S, S, 3, 3, 41) * 0.07
    for f in range(4):
        y = f * F
        for b in range(4):
            x0, x1 = b * BAY + 16, (b + 1) * BAY - 16
            glass_fill(cv, x0, y + 22, x1, y + 168, (0.095, 0.125, 0.125), (0.12, 0.155, 0.16), rng, refl)
            if rng.random() < 0.3:
                blinds(cv, x0, y + 22, x1, y + 168, (0.64, 0.61, 0.55), rng.uniform(0.2, 0.7))
            cv.vgrad(x0, y + 22, x1, y + 46, 0.35, 1.0)   # recess shadow (head)
            cv.hgrad(x0, y + 22, x0 + 8, y + 168, 0.55, 1.0)
            frame = (0.21, 0.19, 0.17)
            cv.rect(x0, y + 22, x1, y + 27, col=frame, rough=0.4, metal=0.6)
            cv.rect(x0, y + 163, x1, y + 168, col=frame, rough=0.4, metal=0.6)
            cv.rect(x0, y + 60, x1, y + 63, col=frame, rough=0.4, metal=0.6)
            mx = (x0 + x1) // 2
            cv.rect(mx - 3, y + 22, mx + 3, y + 168, col=frame, rough=0.4, metal=0.6)
            cv.rect(x0, y + 22, x0 + 4, y + 168, col=frame, rough=0.4, metal=0.6)
            cv.rect(x1 - 4, y + 22, x1, y + 168, col=frame, rough=0.4, metal=0.6)
            for sx in (x0 + 2, x1 - 8):  # weathering streaks below sill corners
                cv.vgrad(sx, y + 170, sx + 6, y + 236, 0.9, 1.0)
            cv.rect(b * BAY + 128, y + 170, b * BAY + 129, y + 256, mul=0.86)  # spandrel joint
        cv.rect(0, y + 168, S, y + 171, mul=0.7)
        cv.rect(0, y + 254, S, y + 256, mul=0.83)
    fin_noise = fbm(S, S, 96, 2, 51)
    for b in range(5):  # vertical pilaster fins (continuous)
        x = b * BAY
        cv.rect(x - 16, 0, x + 16, S, col=(0.845, 0.822, 0.778), rough=0.85, metal=0.0)
        cv.c[:, max(0, x - 16):min(S, x + 16)] += fin_noise[:, max(0, x - 16):min(S, x + 16), None] * 0.025
        cv.rect(x - 16, 0, x - 13, S, mul=1.07)
        cv.hgrad(x + 16, 0, x + 34, S, 0.55, 1.0)
        for f in range(4):
            cv.rect(x - 16, f * F + 254, x + 16, f * F + 256, mul=0.85)
    return cv


def tex_plaster():
    """Warm off-white plaster, broad framed windows and a full-height glass atrium bay."""
    S, F, BAY = 1024, 256, 256
    rng = random.Random(37)
    cv = Canvas(S, S, (0.905, 0.885, 0.835), 0.9, 0.0)
    cv.c += (fbm(S, S, 160, 2, 61) * 0.02 + fbm(S, S, 5, 3, 67) * 0.03)[..., None]
    refl = fbm(S, S, 3, 3, 71) * 0.08
    alu = (0.70, 0.72, 0.73)
    for f in range(4):
        y = f * F
        for b in range(3):
            x0, x1 = b * BAY + 18, (b + 1) * BAY - 18
            glass_fill(cv, x0, y + 40, x1, y + 178, (0.085, 0.11, 0.14), (0.14, 0.18, 0.22), rng, refl)
            if rng.random() < 0.35:
                blinds(cv, x0, y + 40, x1, y + 178, (0.66, 0.64, 0.6), rng.uniform(0.15, 0.6))
            cv.vgrad(x0, y + 40, x1, y + 50, 0.6, 1.0)
            for xx in (x0, x1 - 6, (x0 + x1) // 2 - 3):
                cv.rect(xx, y + 40, xx + 6, y + 178, col=alu, rough=0.3, metal=0.8)
            cv.rect(x0, y + 40, x1, y + 46, col=alu, rough=0.3, metal=0.8)
            cv.rect(x0, y + 172, x1, y + 178, col=alu, rough=0.3, metal=0.8)
            cv.rect(x0 - 4, y + 178, x1 + 4, y + 185, col=(0.8, 0.8, 0.78), rough=0.5, metal=0.2)
            cv.vgrad(x0 - 4, y + 185, x1 + 4, y + 192, 0.78, 1.0)
        cv.rect(0, y + 254, 3 * BAY, y + 256, mul=0.86)
    # atrium bay
    x0, x1 = 3 * BAY + 8, 4 * BAY - 8
    glass_fill(cv, x0, 0, x1, S, (0.13, 0.18, 0.22), (0.05, 0.07, 0.08), rng, refl)
    cv.c[:, x0:x1] += (np.linspace(0.12, 0.0, S, dtype=np.float32)[:, None, None] * np.array([0.6, 0.75, 0.9], np.float32))
    for f in range(4):
        cv.rect(x0, f * F + 244, x1, f * F + 256, col=(0.30, 0.31, 0.32), rough=0.5, metal=0.3)  # slab edge
        cv.rect(x0, f * F + 120, x1, f * F + 125, col=alu, rough=0.3, metal=0.8)
    for xx in range(x0, x1 + 1, 60):
        cv.rect(xx - 3, 0, xx + 3, S, col=alu, rough=0.3, metal=0.8)
    cv.hgrad(x0, 0, x0 + 10, S, 0.6, 1.0)
    return cv


def tex_stucco():
    """Austrian residential render: white PVC windows, roller-shutter boxes, loggia balconies."""
    S, F = 1024, 256
    rng = random.Random(47)
    cv = Canvas(S, S, (0.93, 0.915, 0.88), 0.92, 0.0)
    cv.c += (fbm(S, S, 220, 2, 81) * 0.028 + fbm(S, S, 5, 3, 87) * 0.03)[..., None]
    refl = fbm(S, S, 3, 3, 91) * 0.08
    white = (0.95, 0.95, 0.93)
    for f in range(4):
        y = f * F
        for c in range(4):
            x = c * 256
            if c == 2:  # recessed loggia with balcony door
                cv.rect(x + 16, y + 18, x + 240, y + 236, mul=0.8)
                cv.vgrad(x + 16, y + 18, x + 240, y + 40, 0.75, 1.0)
                glass_fill(cv, x + 88, y + 40, x + 168, y + 236, (0.1, 0.12, 0.14), (0.13, 0.16, 0.19), rng, refl)
                for r in ((x + 82, y + 34, x + 174, y + 41), (x + 82, y + 34, x + 89, y + 236), (x + 167, y + 34, x + 174, y + 236),
                          (x + 125, y + 34, x + 131, y + 236)):
                    cv.rect(*r, col=white, rough=0.5)
                cv.rect(x + 16, y + 160, x + 240, y + 236, col=(0.70, 0.76, 0.78), alpha=0.42)  # frosted railing
                cv.rect(x + 16, y + 156, x + 240, y + 161, col=(0.22, 0.23, 0.24), rough=0.4, metal=0.7)
                for px_ in (x + 16, x + 236):
                    cv.rect(px_, y + 156, px_ + 4, y + 236, col=(0.22, 0.23, 0.24), rough=0.4, metal=0.7)
                cv.rect(x + 12, y + 236, x + 244, y + 249, col=(0.74, 0.73, 0.7), rough=0.8)
                cv.rect(x + 12, y + 247, x + 244, y + 249, mul=0.7)
                cv.vgrad(x + 12, y + 249, x + 244, y + 267, 0.72, 1.0)
            else:
                x0, x1, y0, y1 = x + 77, x + 179, y + 64, y + 188
                cv.rect(x0 - 2, y0 - 12, x1 + 2, y0, col=(0.86, 0.85, 0.82))
                glass_fill(cv, x0, y0, x1, y1, (0.09, 0.105, 0.125), (0.13, 0.16, 0.19), rng, refl)
                if rng.random() < 0.3:
                    d = rng.uniform(0.15, 0.9)
                    yb = y0 + (y1 - y0) * d
                    cv.rect(x0, y0, x1, yb, col=(0.63, 0.64, 0.63))
                    for yy in range(int(y0) + 4, int(yb), 5):
                        cv.rect(x0, yy, x1, yy + 1, mul=0.82)
                elif rng.random() < 0.4:
                    cv.rect(x0 + 6, y0 + 6, x0 + 30, y1 - 6, col=(0.75, 0.72, 0.66), alpha=0.35)
                    cv.rect(x1 - 30, y0 + 6, x1 - 6, y1 - 6, col=(0.75, 0.72, 0.66), alpha=0.35)
                for r in ((x0, y0, x1, y0 + 7), (x0, y1 - 7, x1, y1), (x0, y0, x0 + 7, y1), (x1 - 7, y0, x1, y1),
                          ((x0 + x1) // 2 - 3, y0, (x0 + x1) // 2 + 3, y1)):
                    cv.rect(*r, col=white, rough=0.5)
                cv.hgrad(x0 + 7, y0 + 7, x0 + 13, y1 - 7, 0.6, 1.0)
                cv.rect(x0 - 6, y1, x1 + 6, y1 + 8, col=(0.8, 0.79, 0.76), rough=0.6)
                cv.vgrad(x0 - 6, y1 + 8, x1 + 6, y1 + 15, 0.8, 1.0)
    return cv


def tex_lobby():
    """Ground-floor storefront: fascia, transom, dark recessed glazing, door pair."""
    W, H = 1024, 256
    rng = random.Random(59)
    cv = Canvas(H, W, (0.19, 0.2, 0.21), 0.38, 0.75)
    cv.c += fbm(H, W, 6, 2, 101, aniso=(1, 8))[..., None] * 0.02
    for x in range(0, W + 1, 256):
        cv.rect(x - 1, 0, x + 1, 56, mul=0.6)
    cv.rect(0, 54, W, 56, col=(0.55, 0.56, 0.57))
    refl = fbm(H, W, 3, 3, 111) * 0.06
    glass_fill(cv, 0, 64, W, 246, (0.045, 0.058, 0.07), (0.1, 0.13, 0.16), rng, refl)
    yy, xx = np.mgrid[0:182, 0:W].astype(np.float32)
    glow = np.zeros((182, W), np.float32)
    for _ in range(9):
        cx, cy = rng.uniform(0, W), rng.uniform(40, 150)
        glow += np.exp(-(((xx - cx) / 70) ** 2 + ((yy - cy) / 40) ** 2))
    glow = np.clip(glow, 0, 1)
    cv.c[64:246] += glow[..., None] * np.array([0.16, 0.12, 0.07], np.float32)
    cv.vgrad(0, 64, W, 84, 0.5, 1.0)
    steel = (0.12, 0.125, 0.135)
    cv.rect(0, 56, W, 66, col=steel, rough=0.4, metal=0.7)
    for x in range(0, W + 1, 128):
        cv.rect(x - 4, 56, x + 4, 246, col=steel, rough=0.4, metal=0.7)
    for x0 in (384, 512):  # door pair
        cv.rect(x0 + 4, 66, x0 + 14, 246, col=steel, rough=0.4, metal=0.7)
        cv.rect(x0 + 114, 66, x0 + 124, 246, col=steel, rough=0.4, metal=0.7)
        cv.rect(x0 + 24, 150, x0 + 104, 155, col=(0.7, 0.71, 0.72), rough=0.25, metal=0.9)
    cv.rect(0, 246, W, 256, col=(0.27, 0.27, 0.27), rough=0.8, metal=0.0)
    return cv


def tex_utility():
    S = 512
    cv = Canvas(S, S, (0.74, 0.725, 0.69), 0.92, 0.0)
    cv.c += (fbm(S, S, 96, 2, 121) * 0.03 + fbm(S, S, 4, 3, 127) * 0.05)[..., None]
    cv.vgrad(0, 400, S, S, 1.0, 0.88)
    return cv


def tex_gravel():
    S = 1024
    cv = Canvas(S, S, (0.47, 0.468, 0.455), 0.95)
    rng = np.random.default_rng(5)
    speck = rng.random((S, S)).astype(np.float32)
    pebbles = np.asarray(Image.fromarray((speck * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.8)), np.float32) / 255
    cv.c += ((pebbles - pebbles.mean()) * 0.9 + (speck - 0.5) * 0.09)[..., None]
    cv.c += (fbm(S, S, 8, 3, 131) * 0.05 + fbm(S, S, 3, 2, 137) * 0.035)[..., None]
    tint = fbm(S, S, 48, 2, 139)[..., None] * np.array([0.02, 0.012, -0.01], np.float32)
    cv.c += tint
    return cv


def tex_green():
    """Sedum green-roof beds (1.6 m) between gravel maintenance strips (0.4 m)."""
    S = 1024
    cv = Canvas(S, S, (0.0, 0.0, 0.0), 0.9)
    n1 = fbm(S, S, 24, 3, 151)
    n2 = fbm(S, S, 12, 3, 157)
    fine = _noise(S, S, 400, 400, 163)
    green = np.array([0.30, 0.40, 0.16], np.float32)
    yellow = np.array([0.50, 0.53, 0.21], np.float32)
    red = np.array([0.46, 0.27, 0.19], np.float32)
    t = np.clip(n1 * 0.9 + 0.5, 0, 1)[..., None]
    col = green * (1 - t) + yellow * t
    rmask = np.clip((n2 - 0.25) * 3, 0, 1)[..., None]
    col = col * (1 - rmask * 0.7) + red * rmask * 0.7
    col = col * (1 + fine[..., None] * 0.18)
    cv.c[:] = col
    period = S / 5
    rows = np.arange(S, dtype=np.float32) % period
    path = (rows >= period - 40)[:, None]
    gravel = tex_gravel().c * np.array([1.25, 1.24, 1.22], np.float32)
    cv.c[:] = np.where(path[..., None], gravel, cv.c)
    edge = ((np.abs(rows - (period - 40)) < 2.5) | (rows > period - 2.5))
    cv.c[edge] = np.array([0.33, 0.34, 0.35], np.float32)
    return cv


def tex_tiles(kind):
    """Clay pantiles (terracotta) or anthracite concrete tiles (slate) — 4 m tile."""
    S = 1024
    rng = np.random.default_rng(171 if kind == 'terracotta' else 173)
    courses, cols = (12, 16) if kind == 'terracotta' else (14, 16)
    base = np.array([0.62, 0.30, 0.20] if kind == 'terracotta' else [0.205, 0.215, 0.235], np.float32)
    ch = S / courses
    cw = S / cols
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    course = np.floor(yy / ch).astype(int)
    shift = (course % 2) * (cw / 2) if kind != 'terracotta' else 0
    xs = (xx + shift) % S
    colm = np.floor(xs / cw).astype(int)
    var = rng.normal(0, 1, (courses, cols, 3)).astype(np.float32)
    vtone = rng.normal(0, 1, (courses, cols)).astype(np.float32)
    tone = 1 + vtone[course, colm] * (0.07 if kind == 'terracotta' else 0.05)
    hue = var[course, colm] * (np.array([0.025, 0.015, 0.01], np.float32) if kind == 'terracotta' else 0.006)
    col = base * tone[..., None] + hue
    lx = (xs % cw) / cw
    ly = (yy % ch) / ch
    if kind == 'terracotta':
        shade = 0.72 + 0.38 * np.sin(np.pi * lx) ** 0.6
    else:
        shade = 1 + 0.06 * (1 - ly) - 0.25 * (lx < 0.035)
    shade = shade * (1 - 0.45 * np.clip((ly - 0.86) / 0.14, 0, 1))
    shade = shade * (1 + 0.08 * np.clip((0.08 - ly) / 0.08, 0, 1))
    col = col * shade[..., None]
    col = col * (1 + fbm(S, S, 6, 3, 181)[..., None] * 0.08) + _noise(S, S, 300, 300, 187)[..., None] * 0.015
    cv = Canvas(S, S, (0, 0, 0), 0.62 if kind == 'terracotta' else 0.5)
    cv.c[:] = col
    return cv


def tex_louver():
    S = 256
    cv = Canvas(S, S, (0.66, 0.675, 0.68), 0.42, 0.8)
    for y in range(0, S, 16):
        cv.rect(0, y + 10, S, y + 14, mul=0.55)
        cv.rect(0, y + 14, S, y + 16, mul=1.12)
    cv.rect(0, 0, 4, S, mul=0.7)
    cv.rect(S - 4, 0, S, S, mul=0.7)
    cv.c += fbm(S, S, 8, 2, 191)[..., None] * 0.02
    return cv


def graded_ortho():
    im = Image.open(ORTHO).convert('RGB')
    im = ImageEnhance.Contrast(im).enhance(1.07)
    im = ImageEnhance.Color(im).enhance(1.1)
    a = np.asarray(im, np.float32) / 255
    a = a * np.array([1.035, 1.005, 0.94], np.float32) + np.array([0.012, 0.006, 0.0], np.float32)
    a = np.clip(a, 0, 1) ** 1.03
    im = Image.fromarray((a * 255 + 0.5).astype(np.uint8))
    im = im.filter(ImageFilter.UnsharpMask(radius=1.3, percent=65, threshold=2))
    b = io.BytesIO()
    im.save(b, format='JPEG', quality=90, optimize=True)
    return im, b.getvalue()


def apron_image(ortho: Image.Image):
    """5x5 mirror-extended, progressively softened orthophoto for the area beyond the map."""
    w, h = 400, 300
    small = np.asarray(ortho.resize((w, h), Image.LANCZOS), np.float32) / 255
    big = np.pad(small, ((2 * h, 2 * h), (2 * w, 2 * w), (0, 0)), mode='symmetric')
    blur = np.asarray(Image.fromarray((big * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(5)), np.float32) / 255
    yy, xx = np.mgrid[0:5 * h, 0:5 * w].astype(np.float32)
    dx = np.maximum(0, np.maximum(2 * w - xx, xx - 3 * w)) / w
    dz = np.maximum(0, np.maximum(2 * h - yy, yy - 3 * h)) / h
    d = np.clip(np.sqrt(dx ** 2 + dz ** 2) / 1.6, 0, 1)[..., None]
    soft = np.clip(d * 6, 0, 1)
    out = big * (1 - soft) + blur * soft
    haze = np.array([0.50, 0.55, 0.45], np.float32)
    out = out * (1 - d * 0.35) + haze * d * 0.35
    return jpg(out, 82)


# ════════════════════════════════════════════════════════════════ meshes

class MeshBuf:
    def __init__(self):
        self.P, self.N, self.U, self.I = [], [], [], []

    def add(self, pts, uvs, tris, hint=None):
        nx = ny = nz = 0.0
        for a, b, c in tris:
            A, B, C = pts[a], pts[b], pts[c]
            ux, uy, uz = B[0] - A[0], B[1] - A[1], B[2] - A[2]
            vx, vy, vz = C[0] - A[0], C[1] - A[1], C[2] - A[2]
            nx += uy * vz - uz * vy
            ny += uz * vx - ux * vz
            nz += ux * vy - uy * vx
        ln = math.sqrt(nx * nx + ny * ny + nz * nz)
        if ln < 1e-9:
            return 0
        n = (nx / ln, ny / ln, nz / ln)
        flip = hint is not None and n[0] * hint[0] + n[1] * hint[1] + n[2] * hint[2] < 0
        if flip:
            n = (-n[0], -n[1], -n[2])
        base = len(self.P) // 3
        for p, uv in zip(pts, uvs):
            self.P += p
            self.N += n
            self.U += uv
        added = 0
        for a, b, c in tris:
            A, B, C = pts[a], pts[b], pts[c]
            cr = ((B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1]),
                  (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]),
                  (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]))
            if math.sqrt(cr[0] ** 2 + cr[1] ** 2 + cr[2] ** 2) < 1e-6:
                continue
            self.I += [base + a, base + c, base + b] if flip else [base + a, base + b, base + c]
            added += 1
        return added

    def quad(self, a, b, c, d, uva, uvb, uvc, uvd, hint):
        return self.add([a, b, c, d], [uva, uvb, uvc, uvd], [(0, 1, 2), (0, 2, 3)], hint)


class Scene:
    def __init__(self):
        self.m: dict[str, MeshBuf] = {}
        self.stats = {'roof_tris_failed': 0, 'parapet_fallback': 0, 'pitched': 0, 'flat': 0, 'plant': 0}

    def __getitem__(self, k) -> MeshBuf:
        return self.m.setdefault(k, MeshBuf())


FACADE_SPEC = {  # texture width in metres, bay in metres, storeys per texture tile
    'science': (13.6, 1.7, 4), 'concrete': (13.6, 3.4, 4), 'plaster': (13.6, 3.4, 4),
    'stucco': (12.0, 3.0, 4), 'utility': (6.0, 6.0, 1), 'lobby': (13.6, 1.7, 1),
}


def facade_key(facade: str) -> str:
    return 'stucco' if facade.startswith('stucco') else facade


def edge_u(length: float, spec) -> float:
    """u span for an edge: whole bays when possible (<=15 % stretch), else true metres."""
    texw, bay, _ = spec
    n = round(length / bay)
    if n >= 1 and abs(length - n * bay) / (n * bay) <= 0.15:
        return n * bay / texw
    return length / texw


def wall(scene: Scene, mat: str, a, b, ya0, yb0, ya1, yb1, u0, u1, vfun, out_n):
    """Vertical quad from a to b; bottom heights ya0/yb0, top heights ya1/yb1."""
    pts = [(a[0], ya0, a[1]), (b[0], yb0, b[1]), (b[0], yb1, b[1]), (a[0], ya1, a[1])]
    uvs = [(u0, vfun(ya0)), (u1, vfun(yb0)), (u1, vfun(yb1)), (u0, vfun(ya1))]
    scene[mat].add(pts, uvs, [(0, 1, 2), (0, 2, 3)], out_n)


def outward(a, b):
    dx, dz = b[0] - a[0], b[1] - a[1]
    ln = math.hypot(dx, dz) or 1
    return (dz / ln, 0.0, -dx / ln)


def emit_walls(scene: Scene, b: dict, poly, top_fn, lines=(), wall_top_cut=0.0):
    fkey = facade_key(b['facade'])
    spec = FACADE_SPEC[fkey]
    F = b['F']
    texh = F * spec[2]
    lobby = b['campus'] and fkey in ('science', 'concrete', 'plaster') and b['levels'] >= 2
    mat = f"facade_{b['facade']}"
    split = F if lobby else None
    for i in range(len(poly)):
        a, c = poly[i], poly[(i + 1) % len(poly)]
        L = math.dist(a, c)
        if L < 1e-6:
            continue
        nrm = outward(a, c)
        ts = [0.0, 1.0]
        for (n, k) in lines:
            sa = a[0] * n[0] + a[1] * n[1] - k
            sc = c[0] * n[0] + c[1] * n[1] - k
            if (sa > 1e-9 and sc < -1e-9) or (sa < -1e-9 and sc > 1e-9):
                ts.append(sa / (sa - sc))
        ts.sort()
        span = edge_u(L, spec)
        lspan = edge_u(L, FACADE_SPEC['lobby'])
        for t0, t1 in zip(ts, ts[1:]):
            p0 = (a[0] + (c[0] - a[0]) * t0, a[1] + (c[1] - a[1]) * t0)
            p1 = (a[0] + (c[0] - a[0]) * t1, a[1] + (c[1] - a[1]) * t1)
            h0, h1 = top_fn(p0) - wall_top_cut, top_fn(p1) - wall_top_cut
            if split is not None:
                wall(scene, 'facade_lobby', p0, p1, WALL_BASE, WALL_BASE, split, split, t0 * lspan, t1 * lspan,
                     lambda y: -max(y, 0.0) / F, nrm)
                wall(scene, mat, p0, p1, split, split, h0, h1, t0 * span, t1 * span,
                     lambda y: -(y - F) / texh, nrm)
            else:
                wall(scene, mat, p0, p1, WALL_BASE, WALL_BASE, h0, h1, t0 * span, t1 * span,
                     lambda y: -max(y, 0.0) / texh if fkey != 'utility' else -y / 6.0, nrm)


def roof_uv_frame(b):
    c, u, v, L, W = b['obb']
    return lambda p, s: ((p[0] * u[0] + p[1] * u[1]) / s, (p[0] * v[0] + p[1] * v[1]) / s)


def flat_building(scene: Scene, b: dict, verts, tris):
    poly = b['polygon']
    h = b['height']
    campus = b['campus']
    par_h, par_t, drop = (0.55, 0.35, 0.25) if campus else (0.35, 0.25, 0.15)
    if b['facade'] == 'utility':
        par_h, par_t, drop = 0.18, 0.18, 0.08
    roofmat = 'roof_green' if b['facade'] == 'science' else 'roof_gravel'
    fr = roof_uv_frame(b)
    scene[roofmat].add([(q[0], h, q[1]) for q in verts], [fr(q, 10.0) for q in verts], tris, (0, 1, 0))
    emit_walls(scene, b, poly, lambda p: h, wall_top_cut=drop)
    inner = offset_polygon(poly, par_t)
    outer = offset_polygon(poly, -0.08) if campus else None
    top = h + par_h
    pm = scene['parapet']
    if inner is None:
        scene.stats['parapet_fallback'] += 1
        for i in range(len(poly)):
            a, c = poly[i], poly[(i + 1) % len(poly)]
            L = math.dist(a, c)
            if L < 1e-6:
                continue
            n_in = (-(c[1] - a[1]) / L, (c[0] - a[0]) / L)
            ai = (a[0] + n_in[0] * par_t, a[1] + n_in[1] * par_t)
            ci = (c[0] + n_in[0] * par_t, c[1] + n_in[1] * par_t)
            box_ring(pm, [a, c, ci, ai], h - drop, top)
        b['top'] = top
        return
    O = outer or poly
    n = len(poly)
    for i in range(n):
        j = (i + 1) % n
        o0, o1, i0, i1, v0, v1 = O[i], O[j], inner[i], inner[j], poly[i], poly[j]
        L = math.dist(o0, o1)
        nrm = outward(o0, o1)
        pm.quad((o0[0], h - drop, o0[1]), (o1[0], h - drop, o1[1]), (o1[0], top, o1[1]), (o0[0], top, o0[1]),
                (0, 0), (L, 0), (L, par_h + drop), (0, par_h + drop), nrm)
        pm.quad((o0[0], top, o0[1]), (o1[0], top, o1[1]), (i1[0], top, i1[1]), (i0[0], top, i0[1]),
                (0, 0), (L, 0), (L, 1), (0, 1), (0, 1, 0))
        Li = math.dist(i0, i1)
        pm.quad((i0[0], h, i0[1]), (i1[0], h, i1[1]), (i1[0], top, i1[1]), (i0[0], top, i0[1]),
                (0, 0), (Li, 0), (Li, par_h), (0, par_h), (-nrm[0], 0, -nrm[2]))
        if outer:
            pm.quad((o0[0], h - drop, o0[1]), (v0[0], h - drop, v0[1]), (v1[0], h - drop, v1[1]), (o1[0], h - drop, o1[1]),
                    (0, 0), (0, 0), (0, 0), (0, 0), (0, -1, 0))
    b['top'] = top
    b['inner'] = inner
    rooftop_plant(scene, b)


def box_ring(mb: MeshBuf, quad, y0, y1):
    """Extrude an arbitrary convex quad footprint (CCW or CW) from y0 to y1."""
    q = quad if signed_area(quad) > 0 else quad[::-1]
    mb.add([(p[0], y1, p[1]) for p in q], [(0, 0)] * 4, [(0, 1, 2), (0, 2, 3)], (0, 1, 0))
    for i in range(4):
        a, c = q[i], q[(i + 1) % 4]
        L = math.dist(a, c)
        mb.quad((a[0], y0, a[1]), (c[0], y0, c[1]), (c[0], y1, c[1]), (a[0], y1, a[1]),
                (0, 0), (L, 0), (L, y1 - y0), (0, y1 - y0), outward(a, c))


def obox(scene: Scene, cx, cz, u, hx, hz, y0, y1, side, top, bottom=None, side_uv=None, top_scale=2.0):
    """Oriented box. side_uv=(texw_m, texh_m, y_ref) for facade-mapped sides."""
    v = (-u[1], u[0])
    corners = [(cx + u[0] * sx * hx + v[0] * sz * hz, cz + u[1] * sx * hx + v[1] * sz * hz)
               for sx, sz in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
    if signed_area(corners) < 0:
        corners.reverse()
    scene[top].add([(p[0], y1, p[1]) for p in corners],
                   [((p[0] * u[0] + p[1] * u[1]) / top_scale, (p[0] * v[0] + p[1] * v[1]) / top_scale) for p in corners],
                   [(0, 1, 2), (0, 2, 3)], (0, 1, 0))
    if bottom:
        scene[bottom].add([(p[0], y0, p[1]) for p in corners], [(0, 0)] * 4, [(0, 1, 2), (0, 2, 3)], (0, -1, 0))
    for i in range(4):
        a, c = corners[i], corners[(i + 1) % 4]
        L = math.dist(a, c)
        if side_uv:
            tw, th, yr = side_uv
            vf = lambda y: -(y - yr) / th
            uu = L / tw
        else:
            vf = lambda y: -y / 2.0
            uu = L / 2.0
        scene[side].quad((a[0], y0, a[1]), (c[0], y0, c[1]), (c[0], y1, c[1]), (a[0], y1, a[1]),
                         (0, vf(y0)), (uu, vf(y0)), (uu, vf(y1)), (0, vf(y1)), outward(a, c))


def rect_fits(poly, cx, cz, u, hx, hz, margin):
    v = (-u[1], u[0])
    pts = [(cx, cz)] + [(cx + u[0] * sx * hx + v[0] * sz * hz, cz + u[1] * sx * hx + v[1] * sz * hz)
                        for sx in (-1, 0, 1) for sz in (-1, 0, 1)]
    return all(point_in_polygon(x, z, poly) and distance_to_poly(x, z, poly) >= margin for x, z in pts)


def rooftop_plant(scene: Scene, b: dict):
    poly = b['inner']
    area = abs(signed_area(b['polygon']))
    h = b['height']
    c, u, v, L, W = b['obb']
    rng = random.Random(stable_hash(b['id']))
    placed = []

    def free(cx, cz, r):
        return all(math.hypot(cx - x, cz - z) > r + rr + 0.8 for x, z, rr in placed)

    def try_place(hx, hz, margin, tries=60, along=None):
        for _ in range(tries):
            su = rng.uniform(-L / 2, L / 2) if along is None else along
            sv = rng.uniform(-W / 2, W / 2)
            cx, cz = c[0] + u[0] * su + v[0] * sv, c[1] + u[1] * su + v[1] * sv
            r = math.hypot(hx, hz)
            if free(cx, cz, r) and rect_fits(poly, cx, cz, u, hx, hz, margin):
                placed.append((cx, cz, r))
                return cx, cz
        return None

    if not b['campus']:
        if b['levels'] >= 4 and area > 150:  # lift overrun
            p = try_place(1.4, 1.2, 0.6)
            if p:
                obox(scene, p[0], p[1], u, 1.4, 1.2, h, h + 2.2, f"facade_{b['facade']}", 'parapet',
                     side_uv=(FACADE_SPEC['stucco'][0], RESI_F * 4, h + 0.0))
                scene.stats['plant'] += 1
        return
    fac = f"facade_{b['facade']}"
    fkey = facade_key(b['facade'])
    if area > 350:  # stair/lift penthouse clad like the building
        pw, pd = min(4.5, L * 0.18), min(3.2, W * 0.3)
        p = try_place(pw, pd, 1.2)
        if p:
            obox(scene, p[0], p[1], u, pw, pd, h, h + 3.2, fac, 'parapet', side_uv=(FACADE_SPEC[fkey][0], b['F'] * FACADE_SPEC[fkey][2], h))
            scene.stats['plant'] += 1
    n_hvac = min(7, int(area / 380) + (1 if area > 120 else 0))
    for _ in range(n_hvac):
        hx, hz = rng.choice([(1.3, 0.8), (1.6, 0.9), (2.2, 1.1)])
        p = try_place(hx, hz, 1.0)
        if p:
            obox(scene, p[0], p[1], u, hx, hz, h, h + 1.35, 'rooftop_plant', 'rooftop_plant', top_scale=2.0)
            for s in (-0.5, 0.5):
                gx, gz = p[0] + u[0] * hx * s, p[1] + u[1] * hx * s
                obox(scene, gx, gz, u, min(0.5, hx * 0.3), min(0.5, hz * 0.6), h + 1.35, h + 1.5, 'parapet', 'fan_grille', top_scale=1.0)
            scene.stats['plant'] += 1
    if area > 600:  # skylight rows along the long axis
        rows = 2 if W > 18 else 1
        for r in range(rows):
            sv = (r - (rows - 1) / 2) * W * 0.28
            for k in range(int(L // 9)):
                su = -L / 2 + 6 + k * 9
                cx, cz = c[0] + u[0] * su + v[0] * sv, c[1] + u[1] * su + v[1] * sv
                if free(cx, cz, 2.0) and rect_fits(poly, cx, cz, u, 2.0, 0.9, 1.2):
                    placed.append((cx, cz, 2.0))
                    obox(scene, cx, cz, u, 2.0, 0.9, h, h + 0.45, 'parapet', 'skylight_glass', top_scale=4.0)
                    scene.stats['plant'] += 1
    if b['name'].lower().startswith('tnf'):  # antenna masts on the tower
        for k, su in enumerate((-L * 0.25, L * 0.2)):
            cx, cz = c[0] + u[0] * su, c[1] + u[1] * su
            if rect_fits(poly, cx, cz, u, 0.15, 0.15, 0.5):
                obox(scene, cx, cz, u, 0.12, 0.12, h, h + 7 + 2 * k, 'parapet', 'parapet')


def pitched_building(scene: Scene, b: dict, verts, tris):
    poly = b['polygon']
    c, u, v, L, W = b['obb']
    he = b['height']
    hipped = b['roof'] == 'hipped'
    pitch = math.radians(52 if b['mansard'] else 30 if hipped else 36)
    rise = min(math.tan(pitch) * W / 2, 0.6 * W, 7.5)
    s = rise / (W / 2)
    c0 = (L - W) / 2

    def local(p):
        dx, dz = p[0] - c[0], p[1] - c[1]
        return dx * u[0] + dz * u[1], dx * v[0] + dz * v[1]

    def terms(p):
        lu, lv = local(p)
        g = max(0.0, W / 2 - abs(lv))
        hp = max(0.0, L / 2 - abs(lu)) if hipped else 1e9
        return g, hp

    def hfun(p):
        g, hp = terms(p)
        return he + s * min(g, hp)

    cu = c[0] * u[0] + c[1] * u[1]
    cv_ = c[0] * v[0] + c[1] * v[1]
    lines = [(v, cv_)]
    if hipped:
        lines.append((u, cu))
        for su_, sv_ in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
            n = (su_ * u[0] + sv_ * v[0], su_ * u[1] + sv_ * v[1])
            lines.append((n, c0 + su_ * cu + sv_ * cv_))
    pieces = [[verts[a], verts[b_], verts[c_]] for a, b_, c_ in tris]
    for n, k in lines:
        nxt = []
        for pc in pieces:
            nxt += split_convex(pc, n, k)
        pieces = nxt
    peak = he + rise
    cosp = math.cos(math.atan(s))
    mat = 'roof_slate' if (b['mansard'] or stable_hash(b['id']) % 5 < 2) else 'roof_terracotta'
    for pc in pieces:
        g = (sum(q[0] for q in pc) / len(pc), sum(q[1] for q in pc) / len(pc))
        gt, ht = terms(g)
        along_u = gt <= ht
        pts, uvs = [], []
        for q in pc:
            y = hfun(q)
            lu, lv = local(q)
            slope_d = (peak - y) / max(1e-6, s) / cosp
            uvs.append(((lu if along_u else lv) / 4.0, slope_d / 4.0))
            pts.append((q[0], y, q[1]))
        scene[mat].add(pts, uvs, [(0, i, i + 1) for i in range(1, len(pc) - 1)], (0, 1, 0))
    emit_walls(scene, b, poly, hfun, lines)
    b['top'] = peak


def canopy(scene: Scene, b: dict, verts, tris):
    h = b['height']
    t = 0.3
    fr = roof_uv_frame(b)
    scene['roof_gravel'].add([(q[0], h, q[1]) for q in verts], [fr(q, 10.0) for q in verts], tris, (0, 1, 0))
    scene['parapet'].add([(q[0], h - t, q[1]) for q in verts], [(0, 0)] * len(verts), tris, (0, -1, 0))
    poly = b['polygon']
    for i in range(len(poly)):
        a, c = poly[i], poly[(i + 1) % len(poly)]
        L = math.dist(a, c)
        scene['parapet'].quad((a[0], h - t, a[1]), (c[0], h - t, c[1]), (c[0], h, c[1]), (a[0], h, a[1]),
                              (0, 0), (L, 0), (L, t), (0, t), outward(a, c))
    inner = offset_polygon(poly, 0.4)
    if inner:
        cu = b['obb'][1]
        for q in inner:
            obox(scene, q[0], q[1], cu, 0.14, 0.14, 0, h - t, 'parapet', 'parapet')


def ortho_uv(x, z):
    return ((x - OX0) / (OX1 - OX0), (z - OZ0) / (OZ1 - OZ0))


def ground_and_water(scene: Scene, waters):
    rect = [(OX0, OZ0), (OX1, OZ0), (OX1, OZ1), (OX0, OZ1)]
    if signed_area(rect) < 0:
        rect.reverse()
    holes = [w['polygon'] for w in waters]
    verts, tris = triangulate(rect, holes)
    scene['ground'].add([(q[0], 0.0, q[1]) for q in verts], [ortho_uv(*q) for q in verts], tris, (0, 1, 0))
    # apron ring beyond the orthophoto (5x5 mirrored extension, no overlap with the ground)
    ex, ez = 2 * (OX1 - OX0), 2 * (OZ1 - OZ0)
    outer = [(OX0 - ex, OZ0 - ez), (OX1 + ex, OZ0 - ez), (OX1 + ex, OZ1 + ez), (OX0 - ex, OZ1 + ez)]
    if signed_area(outer) < 0:
        outer.reverse()
    av, at = triangulate(outer, [rect])
    scene['ground_apron'].add([(q[0], 0.0, q[1]) for q in av],
                              [((q[0] - (OX0 - ex)) / (5 * (OX1 - OX0)), (q[1] - (OZ0 - ez)) / (5 * (OZ1 - OZ0))) for q in av], at, (0, 1, 0))
    for w in waters:
        p = w['polygon']
        wv, wt = triangulate(p)
        scene['water'].add([(q[0], WATER_Y, q[1]) for q in wv], [(q[0] / 20, q[1] / 20) for q in wv], wt, (0, 1, 0))
        scene['pond_bed'].add([(q[0], POND_DEPTH, q[1]) for q in wv], [ortho_uv(*q) for q in wv], wt, (0, 1, 0))
        for i in range(len(p)):
            a, c = p[i], p[(i + 1) % len(p)]
            n = outward(a, c)
            ua, uc = ortho_uv(*a), ortho_uv(*c)
            scene['pond_bed'].quad((a[0], POND_DEPTH, a[1]), (c[0], POND_DEPTH, c[1]), (c[0], 0.0, c[1]), (a[0], 0.0, a[1]),
                                   ua, uc, uc, ua, (-n[0], 0, -n[2]))


# ════════════════════════════════════════════════════════════════ GLB writer

def write_glb(scene: Scene, textures: dict, materials: dict) -> tuple[bytes, dict]:
    binary = bytearray()
    views, accessors, images, gl_textures, gl_materials, meshes, nodes = [], [], [], [], [], [], []
    report = {}

    def append(raw: bytes, target=None):
        while len(binary) % 4:
            binary.append(0)
        off = len(binary)
        binary.extend(raw)
        view = {'buffer': 0, 'byteOffset': off, 'byteLength': len(raw)}
        if target:
            view['target'] = target
        views.append(view)
        return len(views) - 1

    tex_index = {}
    for key, (data, mime, sampler) in textures.items():
        images.append({'bufferView': append(data), 'mimeType': mime, 'name': key})
        gl_textures.append({'source': len(images) - 1, 'sampler': sampler, 'name': key})
        tex_index[key] = len(gl_textures) - 1
    for name, mb in scene.m.items():
        if not mb.I:
            continue
        P = np.asarray(mb.P, dtype='<f4').reshape(-1, 3)
        N = np.asarray(mb.N, dtype='<f4').reshape(-1, 3)
        U = np.asarray(mb.U, dtype='<f4').reshape(-1, 2)
        I = np.asarray(mb.I, dtype='<u4')
        assert len(P) == len(N) == len(U), name
        assert np.isfinite(P).all() and np.isfinite(N).all() and np.isfinite(U).all(), name
        assert I.max() < len(P) and len(I) % 3 == 0, name
        T = P[I.reshape(-1, 3)]
        area = np.linalg.norm(np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]), axis=1)
        bad = int((area < 1e-7).sum())
        assert bad == 0, f'{name}: {bad} degenerate triangles'
        tri_n = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
        vn = N[I.reshape(-1, 3)[:, 0]]
        inverted = int(((tri_n * vn).sum(1) <= 0).sum())
        assert inverted == 0, f'{name}: {inverted} triangles wound against their normal'
        pv = append(P.tobytes(), 34962)
        nv = append(N.tobytes(), 34962)
        uv = append(U.tobytes(), 34962)
        iv = append(I.tobytes(), 34963)
        pmin, pmax = P.min(0).tolist(), P.max(0).tolist()
        accessors += [
            {'bufferView': pv, 'componentType': 5126, 'count': len(P), 'type': 'VEC3', 'min': pmin, 'max': pmax},
            {'bufferView': nv, 'componentType': 5126, 'count': len(N), 'type': 'VEC3'},
            {'bufferView': uv, 'componentType': 5126, 'count': len(U), 'type': 'VEC2'},
            {'bufferView': iv, 'componentType': 5125, 'count': len(I), 'type': 'SCALAR'},
        ]
        a0 = len(accessors) - 4
        spec = materials[name]
        pbr = {'baseColorFactor': list(spec.get('color', (1, 1, 1, 1))),
               'metallicFactor': spec.get('metal', 0.0), 'roughnessFactor': spec.get('rough', 0.9)}
        if 'tex' in spec:
            pbr['baseColorTexture'] = {'index': tex_index[spec['tex']]}
        if 'mr' in spec:
            pbr['metallicRoughnessTexture'] = {'index': tex_index[spec['mr']]}
            pbr['metallicFactor'] = 1.0
            pbr['roughnessFactor'] = 1.0
        mat = {'name': name, 'pbrMetallicRoughness': pbr}
        if spec.get('blend'):
            mat['alphaMode'] = 'BLEND'
        gl_materials.append(mat)
        meshes.append({'name': name, 'primitives': [{'attributes': {'POSITION': a0, 'NORMAL': a0 + 1, 'TEXCOORD_0': a0 + 2},
                                                     'indices': a0 + 3, 'material': len(gl_materials) - 1}]})
        nodes.append({'mesh': len(meshes) - 1, 'name': name})
        report[name] = {'verts': len(P), 'tris': len(I) // 3, 'min': [round(x, 2) for x in pmin], 'max': [round(x, 2) for x in pmax]}
    gltf = {
        'asset': {'version': '2.0', 'generator': 'JKU campus pure-python builder v4'},
        'scene': 0, 'scenes': [{'nodes': list(range(len(nodes)))}], 'nodes': nodes, 'meshes': meshes,
        'materials': gl_materials, 'images': images, 'textures': gl_textures,
        'samplers': [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497},
                     {'magFilter': 9729, 'minFilter': 9987, 'wrapS': 33071, 'wrapT': 33071}],
        'bufferViews': views, 'accessors': accessors, 'buffers': [{'byteLength': 0}],
    }
    while len(binary) % 4:
        binary.append(0)
    gltf['buffers'][0]['byteLength'] = len(binary)
    j = json.dumps(gltf, separators=(',', ':')).encode()
    j += b' ' * ((4 - len(j) % 4) % 4)
    glb = b'glTF' + struct.pack('<II', 2, 12 + 8 + len(j) + 8 + len(binary)) + struct.pack('<I', len(j)) + b'JSON' + j + \
        struct.pack('<I', len(binary)) + b'BIN\0' + bytes(binary)
    return glb, report


# ════════════════════════════════════════════════════════════════ main

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    data = build_dataset(fetch_osm())
    scene = Scene()

    for b in data['buildings'] + data['canopies']:
        b['obb'] = oriented_box(b['polygon'])
        xs = [q[0] for q in b['polygon']]
        zs = [q[1] for q in b['polygon']]
        b['bbox'] = (min(xs), max(xs), min(zs), max(zs))
        b['height'] = b.get('height') or round(b['levels'] * b['F'], 2)
    tri_cache = {}
    for b in data['buildings'] + data['canopies']:
        verts, tris = triangulate(b['polygon'])  # raises on any failure -> build aborts
        tri_cache[b['id']] = (verts, tris)
    for b in data['canopies']:
        canopy(scene, b, *tri_cache[b['id']])
    facade_count = {}
    for b in data['buildings']:
        verts, tris = tri_cache[b['id']]
        c, u, v, L, W = b['obb']
        fill = abs(signed_area(b['polygon'])) / max(1e-6, L * W)
        if b['roof'] != 'flat' and fill >= 0.72 and len(b['polygon']) <= 14 and 4 <= W <= 26:
            pitched_building(scene, b, verts, tris)
            scene.stats['pitched'] += 1
        else:
            b['roof'] = 'flat'
            flat_building(scene, b, verts, tris)
            scene.stats['flat'] += 1
        facade_count[b['facade']] = facade_count.get(b['facade'], 0) + 1
    ground_and_water(scene, data['water'])

    # textures
    ortho_img, ortho_jpg = graded_ortho()
    print('textures…', flush=True)
    sci, con, pla, stu, lob = tex_science(), tex_concrete(), tex_plaster(), tex_stucco(), tex_lobby()
    textures = {
        'ortho': (ortho_jpg, 'image/jpeg', 1), 'apron': (apron_image(ortho_img), 'image/jpeg', 1),
        'fac_science': (jpg(sci.c), 'image/jpeg', 0), 'mr_science': (mr_png(sci.r, sci.m), 'image/png', 0),
        'fac_concrete': (jpg(con.c), 'image/jpeg', 0), 'mr_concrete': (mr_png(con.r, con.m), 'image/png', 0),
        'fac_plaster': (jpg(pla.c), 'image/jpeg', 0), 'mr_plaster': (mr_png(pla.r, pla.m), 'image/png', 0),
        'fac_stucco': (jpg(stu.c), 'image/jpeg', 0), 'mr_stucco': (mr_png(stu.r, stu.m), 'image/png', 0),
        'fac_lobby': (jpg(lob.c), 'image/jpeg', 0), 'mr_lobby': (mr_png(lob.r, lob.m), 'image/png', 0),
        'fac_utility': (jpg(tex_utility().c, 85), 'image/jpeg', 0),
        'roof_gravel': (jpg(tex_gravel().c, 84), 'image/jpeg', 0), 'roof_green': (jpg(tex_green().c, 84), 'image/jpeg', 0),
        'roof_terracotta': (jpg(tex_tiles('terracotta').c, 86), 'image/jpeg', 0),
        'roof_slate': (jpg(tex_tiles('slate').c, 86), 'image/jpeg', 0),
        'louver': (jpg(tex_louver().c, 88), 'image/jpeg', 0),
    }
    materials = {
        'ground': {'tex': 'ortho', 'rough': 0.95}, 'ground_apron': {'tex': 'apron', 'rough': 0.97},
        'pond_bed': {'tex': 'ortho', 'color': (0.42, 0.46, 0.4, 1), 'rough': 0.95},
        'water': {'color': (0.09, 0.27, 0.30, 0.86), 'rough': 0.08, 'metal': 0.0, 'blend': True},
        'facade_science': {'tex': 'fac_science', 'mr': 'mr_science'},
        'facade_concrete': {'tex': 'fac_concrete', 'mr': 'mr_concrete'},
        'facade_plaster': {'tex': 'fac_plaster', 'mr': 'mr_plaster'},
        'facade_lobby': {'tex': 'fac_lobby', 'mr': 'mr_lobby'},
        'facade_utility': {'tex': 'fac_utility', 'rough': 0.92},
        'roof_gravel': {'tex': 'roof_gravel', 'rough': 0.96},
        'roof_green': {'tex': 'roof_green', 'rough': 0.9},
        'roof_terracotta': {'tex': 'roof_terracotta', 'rough': 0.62},
        'roof_slate': {'tex': 'roof_slate', 'rough': 0.5},
        'parapet': {'color': (0.165, 0.172, 0.18, 1), 'metal': 0.55, 'rough': 0.45},
        'rooftop_plant': {'tex': 'louver', 'metal': 0.75, 'rough': 0.42},
        'fan_grille': {'color': (0.05, 0.055, 0.06, 1), 'metal': 0.6, 'rough': 0.6},
        'skylight_glass': {'color': (0.07, 0.10, 0.13, 1), 'metal': 0.35, 'rough': 0.05},
    }
    for k, tint in STUCCO_TINTS.items():
        materials[f'facade_{k}'] = {'tex': 'fac_stucco', 'mr': 'mr_stucco', 'color': (*tint, 1)}
    glb, report = write_glb(scene, textures, materials)

    nav = build_nav(data)
    check = nav.pop('_check')
    for n in nav['npcSpawns'] + nav['hackNodes']:
        assert check(n['x'], n['z'], 2.4), f"{n['id']} not clear of buildings/water"
    for sp in nav['spawnPoints'] + nav['lootSpawns']:
        assert check(sp['x'], sp['z'], 2.9), f'spawn {sp} not clear'
    assert {n['id'] for n in nav['npcSpawns']} == {'prof_compiler', 'mensa_sepp', 'sysadmin_heli', 'pond_dj'}

    size_mb = len(glb) / 1024 / 1024
    assert size_mb < 8, f'GLB too large: {size_mb:.2f} MB'
    (OUT / 'jku-campus.glb').write_bytes(glb)
    (OUT / 'jku-nav.json').write_text(json.dumps(nav, separators=(',', ':'), ensure_ascii=False))

    tex_bytes = sum(len(v[0]) for v in textures.values())
    print(f"Wrote {OUT / 'jku-campus.glb'} ({size_mb:.2f} MiB, textures {tex_bytes / 1024 / 1024:.2f} MiB)")
    print(f"Buildings {len(data['buildings'])} (+{len(data['canopies'])} canopies): {scene.stats}")
    print('Facades:', dict(sorted(facade_count.items())))
    print(f"Water bodies {len(data['water'])}, colliders {len(nav['colliders'])}, landmarks {len(nav['landmarks'])}, "
          f"spawns {len(nav['spawnPoints'])}, loot {len(nav['lootSpawns'])}, NPCs {len(nav['npcSpawns'])}")
    tv = sum(r['verts'] for r in report.values())
    tt = sum(r['tris'] for r in report.values())
    print(f'Meshes {len(report)}, verts {tv}, tris {tt}, all indices uint32, 0 degenerate/inverted triangles')
    for k, r in report.items():
        print(f"  {k:22s} {r['tris']:7d} tris  min {r['min']}  max {r['max']}")


if __name__ == '__main__':
    main()
