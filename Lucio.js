/**
 * @Lucio v8.0.0 — Zero-Dependency 3D Modeling MCP Server (Cloudflare Worker)
 * -------------------------------------------------------------------------
 * Built for Roblox, games, and 3D printing — 100% pure JS, zero npm packages.
 *
 * Features:
 *   - 12 procedural geometry generators (box, cylinder, cone, prism, sphere,
 *     torus, lathe, extrude, sweep, gear, arch, sdf organic Surface Nets)
 *   - Detail modifiers: subdivide (smooth midpoint relaxation), displace (3D FBM
 *     noise), deform (twist, bend, taper), mirror symmetry, repeat arrays
 *   - Embedded procedural PBR textures (UV box-projection + 10 pure-JS texture
 *     generators baked as real PNGs inside .glb binary chunks!)
 *   - CPU software rasterizer (Phong shading, UV texture sampling, alpha blend,
 *     rim/specular, y=0 grid, labeled 4-view PNG turnaround) so the AI sees its
 *     exact geometry AND textures before exporting
 *   - Exporters:
 *       * Binary glTF 2.0 (.glb) with embedded PNG textures + sRGB->linear PBR
 *       * Binary STL (.stl) for 3D printing (Bambu Studio, PrusaSlicer, Cura)
 *       * Wavefront OBJ (.obj)
 *   - Target-aware validation (`roblox` triangle budget, `3d_print` floating
 *     island & grounding check, `game` PBR check)
 */

const SERVER_NAME = "Lucio";
const SERVER_VERSION = "8.0.0";
const PROTOCOL_VERSION = "2025-03-26";

const LUCIO_INSTRUCTIONS = `You are using @Lucio v${SERVER_VERSION}, a procedural 3D modeling engine with embedded PBR textures, subdivision/noise/deform modifiers, CPU visual rendering, and export for Roblox, games, and 3D printing.

WORKFLOW:
1. DECOMPOSE the reference image or prompt into layered, named parts: primary silhouette, secondary beveled trim, grooves/recesses, repeated micro-details (rivets, wraps, rings, spikes, scales), and glowing/translucent accents.
2. PICK THE BEST GENERATOR:
   - sdf: organic smooth-blended sculpting (hands, creatures, characters, faces, rocks, armor pads, carved fuller grooves via smooth_subtract). Supports resolution 16..56.
   - extrude: beveled 2D polygon silhouettes (blades, shields, wings, emblems, roofs).
   - lathe: revolved [r, y] profiles (bottles, potions, grips, pommels, barrels, vases, pillars).
   - sweep: tapered tubes along 3D [x,y,z] paths (curved horns, vines, pipes, handles, claws).
   - gear / arch: toothed mechanical cogs & curved bands/pauldrons/crowns.
   - box (with bevel) / cylinder / cone / prism / sphere / torus.
3. ADD REAL DETAIL (use these modifiers instead of leaving flat boxes!):
   - subdivide: 1 or 2 (smooths low-poly control cages into organic/stylized forms)
   - displace: { strength, scale, octaves? } (3D noise surface relief: bark, rock, hammered metal, wrinkles)
   - deform: { twist?, bend?, taper? } (twist/bend in degrees, taper factor along Y)
   - repeat: { count, axis, radius?, angleStart?, angleEnd?, offset? } (radial rings or linear rows of bolts/spikes/ribs/petals)
   - mirror: "x" | "y" | "z" (symmetric pairs with corrected winding)
4. ALWAYS ASSIGN TEXTURES & PBR MATERIALS:
   - material.texture: "wood" | "metal" | "rusted_metal" | "scratched_paint" | "duct_tape" | "camo" | "carbon_fiber" | "stone" | "leather" | "skin" | "fabric" | "lava" | "energy" | "scales" | "bricks" | "noise" | "none" (auto-picked if omitted so every GLB has real embedded PNG textures!)
   - material.textureColor2 (optional secondary blend hex), textureScale (UV tiling, default 1)
   - material.color, metallic (0..1), roughness (0..1), emissive, emissiveIntensity, opacity (0..1)
5. CHECK TARGET:
   - target: "roblox" (warns if > 10k-20k tris for MeshPart; keep silhouettes bold & crisp)
   - target: "3d_print" (checks zero detached/floating parts & resting cleanly on y = 0; export format: "stl")
   - target: "game" (default; PBR GLB with embedded PNG textures)
6. CALL preview_scene FIRST: It CPU-renders a labeled 4-view PNG turnaround (FRONT, RIGHT, BACK, ISO) WITH your actual procedural textures sampled on every surface. Visually inspect it, refine proportions/details/textures, and re-preview until it looks great.
7. CALL export_model (format: "glb" for Roblox/games, "stl" for 3D printing, or "obj").`;

// ============================================================================
// Vector, Color, Noise & Matrix Math (Pure JS)
// ============================================================================

const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  cross: (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  norm: (a) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return l > 1e-8 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0];
  },
};

const degToRad = (d) => (d * Math.PI) / 180;
const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp01 = (n) => Math.max(0, Math.min(1, Number(n)));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (t) => t * t * (3 - 2 * t);

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c) {
  const x = Math.max(0, c);
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

function parseHexColorSRGB(hex, fallback = [0.78, 0.78, 0.8]) {
  if (typeof hex !== "string") return fallback;
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) return clean.split("").map((c) => parseInt(c + c, 16) / 255);
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
    ];
  }
  return fallback;
}

// Fast deterministic hash noise (2D & 3D)
function hash3(ix, iy, iz) {
  let n = (ix * 374761393 + iy * 668265263 + iz * 2147483647) | 0;
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise3D(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smoothstep(x - ix), fy = smoothstep(y - iy), fz = smoothstep(z - iz);
  const c000 = hash3(ix, iy, iz), c100 = hash3(ix + 1, iy, iz);
  const c010 = hash3(ix, iy + 1, iz), c110 = hash3(ix + 1, iy + 1, iz);
  const c001 = hash3(ix, iy, iz + 1), c101 = hash3(ix + 1, iy, iz + 1);
  const c011 = hash3(ix, iy + 1, iz + 1), c111 = hash3(ix + 1, iy + 1, iz + 1);
  const x00 = lerp(c000, c100, fx), x10 = lerp(c010, c110, fx);
  const x01 = lerp(c001, c101, fx), x11 = lerp(c011, c111, fx);
  return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz);
}

function fbm3D(x, y, z, octaves = 3) {
  let sum = 0, amp = 0.5, freq = 1, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise3D(x * freq, y * freq, z * freq) * amp;
    norm += amp; amp *= 0.5; freq *= 2.03;
  }
  return sum / Math.max(norm, 1e-6);
}

// Tileable 2D periodic value noise for seamless procedural textures
function tileNoise2D(u, v, period) {
  const x = u * period, y = v * period;
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = smoothstep(x - ix), fy = smoothstep(y - iy);
  const wrap = (n) => ((n % period) + period) % period;
  const x0 = wrap(ix), x1 = wrap(ix + 1), y0 = wrap(iy), y1 = wrap(iy + 1);
  const a = hash3(x0, y0, period), b = hash3(x1, y0, period);
  const c = hash3(x0, y1, period), d = hash3(x1, y1, period);
  return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
}

function tileFbm2D(u, v, basePeriod = 4, octaves = 4) {
  let sum = 0, amp = 0.5, p = basePeriod, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise2D(u, v, p) * amp;
    norm += amp; amp *= 0.5; p *= 2;
  }
  return sum / Math.max(norm, 1e-6);
}

function buildTransformMatrix(pos = [0, 0, 0], rotDeg = [0, 0, 0], scl = [1, 1, 1]) {
  const [rx, ry, rz] = rotDeg.map(degToRad);
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  const r00 = cz * cy, r01 = cz * sy * sx - sz * cx, r02 = cz * sy * cx + sz * sx;
  const r10 = sz * cy, r11 = sz * sy * sx + cz * cx, r12 = sz * sy * cx - cz * sx;
  const r20 = -sy, r21 = cy * sx, r22 = cy * cx;
  const [px, py, pz] = pos, [kx, ky, kz] = scl;
  return {
    pos: (p) => [
      r00 * p[0] * kx + r01 * p[1] * ky + r02 * p[2] * kz + px,
      r10 * p[0] * kx + r11 * p[1] * ky + r12 * p[2] * kz + py,
      r20 * p[0] * kx + r21 * p[1] * ky + r22 * p[2] * kz + pz,
    ],
    norm: (n) => {
      const ix = Math.abs(kx) > 1e-8 ? n[0] / kx : 0;
      const iy = Math.abs(ky) > 1e-8 ? n[1] / ky : 0;
      const iz = Math.abs(kz) > 1e-8 ? n[2] / kz : 0;
      return v3.norm([
        r00 * ix + r01 * iy + r02 * iz,
        r10 * ix + r11 * iy + r12 * iz,
        r20 * ix + r21 * iy + r22 * iz,
      ]);
    },
  };
}

function computeSmoothNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
    const ux = positions[b] - ax, uy = positions[b + 1] - ay, uz = positions[b + 2] - az;
    const vx = positions[c] - ax, vy = positions[c + 1] - ay, vz = positions[c + 2] - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
    normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
    normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (l > 1e-8) { normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l; }
    else { normals[i] = 0; normals[i + 1] = 1; normals[i + 2] = 0; }
  }
  return Array.from(normals);
}

// ============================================================================
// Pure-JS Procedural PBR Texture Generator (Embedded in .glb + Sampled on CPU)
// ============================================================================

const TEXTURE_DOCS = {
  wood:    "Flowing organic wood grain rings (grips, shields, shafts, furniture)",
  metal:   "Brushed directional metal streaks with micro-wear (blades, armor, gears)",
  stone:   "Mottled rock/marble with dark veins (statues, pillars, castles, gems)",
  leather: "Pebbled organic leather grain (handles, straps, boots, grips)",
  skin:    "Subtle warm organic mottling + micro-pore grain (hands, characters)",
  fabric:  "Crisp woven crosshatch textile pattern (cloaks, banners, cushions)",
  lava:    "Glowing molten cracks over dark crust (fire swords, magma golems)",
  energy:  "Bright plasma filaments and arcs (magic cores, shields, sci-fi weapons)",
  scales:  "Overlapping reptile/armor diamond scales (dragons, chainmail, handles)",
  bricks:  "Staggered masonry blocks with recessed mortar lines (walls, towers)",
  noise:   "Smooth multi-octave organic FBM surface variation (general fallback)",
  none:    "Disable embedded texture and export solid baseColorFactor only",
};

function applyDecalToMaps(rgba, height, size, decal) {
  if (!decal || !decal.type) return;
  const col = parseHexColorSRGB(decal.color || "#e8ca2e");
  const bg = decal.bgColor ? parseHexColorSRGB(decal.bgColor) : null;
  const sc = Math.max(0.2, Math.min(1.0, Number(decal.scale ?? 0.8)));
  const ink = parseHexColorSRGB(decal.inkColor || "#16181c");
  const put = (x, y, c, a = 1) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = Math.round(lerp(rgba[i], c[0] * 255, a));
    rgba[i + 1] = Math.round(lerp(rgba[i + 1], c[1] * 255, a));
    rgba[i + 2] = Math.round(lerp(rgba[i + 2], c[2] * 255, a));
    height[y * size + x] = Math.min(1, height[y * size + x] + 0.08 * a);
  };
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size * 2 - 1;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size * 2 - 1;
      const du = u / sc, dv = v / sc;
      if (decal.type === "stripe") {
        if (Math.abs((du + dv) * 1.4 % 1) < 0.24) put(x, y, col, 0.9);
      } else if (decal.type === "hazard") {
        const s = ((du + dv) * 2.5 + 10) % 1;
        put(x, y, s < 0.5 ? col : ink, 0.92);
      } else if (decal.type === "smiley") {
        const d = Math.hypot(du, dv);
        if (d < 0.82) {
          put(x, y, bg || col, 0.96);
          if (Math.hypot(du + 0.28, dv + 0.22) < 0.11 || Math.hypot(du - 0.28, dv + 0.22) < 0.11) put(x, y, ink, 0.98);
          const md = Math.hypot(du, dv - 0.05);
          if (dv > 0.1 && md > 0.36 && md < 0.49) put(x, y, ink, 0.98);
        }
      } else if (decal.type === "crosshair") {
        const d = Math.hypot(du, dv);
        if ((d > 0.55 && d < 0.68) || (d < 0.72 && (Math.abs(du) < 0.05 || Math.abs(dv) < 0.05))) put(x, y, col, 0.95);
      } else if (decal.type === "star") {
        const a = Math.atan2(dv, du), r = Math.hypot(du, dv);
        const starR = 0.42 + 0.38 * Math.pow(Math.max(0, Math.cos(a * 5 + Math.PI / 2)), 2);
        if (r < starR) put(x, y, col, 0.94);
      }
    }
  }
}

function generateProceduralPBRMaps(kind, baseSRGB, color2SRGB, size = 128, baseRough = 0.55, baseMetal = 0.1, decal = null) {
  const rgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const c1 = baseSRGB;
  const c2 = color2SRGB || [
    Math.max(0, c1[0] * 0.68),
    Math.max(0, c1[1] * 0.68),
    Math.max(0, c1[2] * 0.68),
  ];

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let t = 0.5, h = 0.5, glow = 0;

      switch (kind) {
        case "wood": {
          const n = tileFbm2D(u, v, 4, 3);
          const ring = Math.sin((u * 10 + n * 4.5) * Math.PI * 2) * 0.5 + 0.5;
          const fine = tileNoise2D(u, v, 24) * 0.16;
          t = clamp01(ring * 0.8 + fine); h = t;
          break;
        }
        case "metal": {
          const streak = tileNoise2D(u, v * 0.25 + 0.1, 32);
          const micro = tileFbm2D(u, v, 8, 3);
          t = clamp01(0.32 + streak * 0.38 + micro * 0.3); h = t * 0.65;
          break;
        }
        case "stone": {
          const n1 = tileFbm2D(u, v, 4, 4);
          const n2 = Math.abs(tileFbm2D(u + 0.3, v + 0.7, 6, 4) - 0.5) * 2;
          const vein = Math.pow(clamp01(1 - n2 * 4.2), 2.2);
          t = clamp01(n1 * 0.82 + vein * 0.45); h = clamp01(n1 * 0.9 - vein * 0.35);
          break;
        }
        case "leather": {
          const cell = tileNoise2D(u, v, 18);
          const fbm = tileFbm2D(u, v, 6, 3);
          t = clamp01(cell * 0.5 + fbm * 0.5); h = t;
          break;
        }
        case "skin": {
          // Smooth, natural organic mottling (zero harsh speckly grain!)
          const mottle = tileFbm2D(u, v, 4, 3);
          const soft = tileFbm2D(u + 0.21, v + 0.47, 8, 2);
          t = clamp01(0.45 + mottle * 0.38 + soft * 0.17);
          h = clamp01(0.42 + soft * 0.35 + tileNoise2D(u, v, 24) * 0.14);
          break;
        }
        case "fabric": {
          const gx = Math.sin(u * 24 * Math.PI * 2) * 0.5 + 0.5;
          const gy = Math.sin(v * 24 * Math.PI * 2) * 0.5 + 0.5;
          const weave = Math.abs(gx - gy);
          t = clamp01(weave * 0.78 + tileFbm2D(u, v, 6, 2) * 0.18); h = weave;
          break;
        }
        case "lava": {
          const f = tileFbm2D(u, v, 4, 4);
          const ridge = Math.pow(clamp01(1 - Math.abs(f - 0.5) * 5.2), 2.0);
          t = clamp01(ridge); h = clamp01(1 - ridge); glow = ridge * 0.55;
          break;
        }
        case "energy": {
          const w1 = Math.sin((u * 3 + tileFbm2D(u, v, 4, 3) * 2.5) * Math.PI * 2) * 0.5 + 0.5;
          const w2 = tileFbm2D(u + 0.2, v, 6, 3);
          const pulse = Math.pow(clamp01(w1 * 0.65 + w2 * 0.5), 1.7);
          t = pulse; h = pulse; glow = pulse * 0.45;
          break;
        }
        case "scales": {
          const cols = 8, rows = 8;
          const su = (u * cols) % 1, rowIdx = Math.floor(v * rows), sv = (v * rows) % 1;
          const dx = ((su + (rowIdx % 2) * 0.5) % 1) - 0.5, dy = sv - 0.5;
          t = clamp01(1 - smoothstep(clamp01(Math.hypot(dx, dy * 1.15) * 2.0))); h = t;
          break;
        }
        case "brushed_gunmetal": {
          const fine = tileNoise2D(u * 0.25, v * 0.08 + 0.1, 40) * 0.08;
          const sheen = Math.sin((u * 1.0 + tileFbm2D(u, v, 2, 1) * 0.15) * Math.PI * 2) * 0.04;
          t = clamp01(0.68 + fine + sheen);
          h = clamp01(0.55 + fine * 0.6);
          break;
        }
        case "anodized": {
          const micro = tileNoise2D(u, v, 48) * 0.05;
          const grad = (tileFbm2D(u, v, 2, 1) - 0.5) * 0.06;
          t = clamp01(0.76 + micro + grad);
          h = clamp01(0.52 + micro * 0.4);
          break;
        }
        case "polymer": {
          const stipple = tileNoise2D(u, v, 56) * 0.14;
          t = clamp01(0.64 + stipple);
          h = clamp01(0.45 + stipple * 0.8);
          break;
        }
        case "bakelite": {
          const swirl = tileFbm2D(u * 1.2, v * 0.8 + 0.3, 3, 2);
          const vein = Math.sin((u * 3.5 + swirl * 3.0) * Math.PI * 2) * 0.5 + 0.5;
          t = clamp01(0.32 + vein * 0.58);
          h = clamp01(0.55 + vein * 0.08);
          break;
        }
        case "aged_brass": {
          const tarnish = smoothstep(clamp01((tileFbm2D(u, v, 3, 2) - 0.45) * 2.4));
          const brush = tileNoise2D(u * 0.3, v * 0.1, 32) * 0.09;
          t = clamp01(lerp(0.84 + brush, 0.36, tarnish * 0.55));
          h = clamp01(0.56 + brush * 0.4);
          break;
        }
        case "chrome": {
          const s = tileNoise2D(u * 0.2, v * 0.05, 48) * 0.04;
          t = clamp01(0.92 + s);
          h = 0.5;
          break;
        }
        case "bricks": {
          const rows = 6, cols = 4, rIdx = Math.floor(v * rows);
          const bx = ((u * cols + (rIdx % 2) * 0.5) % 1), by = (v * rows) % 1;
          const mortar = bx < 0.06 || bx > 0.94 || by < 0.08 || by > 0.92;
          t = mortar ? 0.08 : clamp01(0.6 + tileFbm2D(u, v, 8, 2) * 0.28);
          h = mortar ? 0.0 : clamp01(0.85 + tileFbm2D(u, v, 12, 2) * 0.15);
          break;
        }
        case "rusted_metal": {
          // Brushed gunmetal steel with localized smooth dark oxide patches (no static noise)
          const brush = tileNoise2D(u * 0.5, v * 0.18 + 0.1, 20) * 0.14;
          const macro = tileFbm2D(u, v, 2, 2);
          const rustPatch = smoothstep(clamp01((macro - 0.58) * 3.2));
          t = clamp01(lerp(0.72 + brush, 0.18 + macro * 0.12, rustPatch));
          h = clamp01(lerp(0.62, 0.44, rustPatch) + brush * 0.25);
          break;
        }
        case "scratched_paint": {
          // Clean satin painted metal with subtle tonal variation & a few thin linear scratches
          const smooth = tileFbm2D(u, v, 2, 2) * 0.12;
          const l1 = Math.abs((u * 2.0 + v * 0.7) % 1 - 0.5);
          const l2 = Math.abs((u * 0.8 - v * 2.2 + 10) % 1 - 0.5);
          const sGate = tileNoise2D(u, v, 6) > 0.52 ? 1.0 : 0.0;
          const scratch = ((l1 < 0.008 && sGate) || (l2 < 0.007 && tileNoise2D(u + 0.3, v, 5) > 0.62)) ? 0.65 : 0.0;
          t = clamp01(lerp(0.84 + smooth, 0.22, scratch));
          h = clamp01(0.65 - scratch * 0.28);
          break;
        }
        case "duct_tape": {
          // Smooth overlapping tape strips with very faint cloth weave
          const weave = (Math.sin(u * 32 * Math.PI * 2) * Math.sin(v * 32 * Math.PI * 2)) * 0.04;
          const band = Math.abs((v * 3) % 1 - 0.5) < 0.04 ? -0.14 : 0.0;
          const shade = (tileFbm2D(u, v, 2, 2) - 0.5) * 0.14;
          t = clamp01(0.72 + shade + band + weave);
          h = clamp01(0.56 + band * 0.8 + weave * 0.6);
          break;
        }
        case "camo": {
          const n1 = tileFbm2D(u, v, 3, 3);
          const n2 = tileFbm2D(u + 0.45, v + 0.22, 4, 3);
          t = n1 > 0.58 ? 0.92 : n2 > 0.56 ? 0.55 : n1 < 0.32 ? 0.12 : 0.35;
          h = clamp01(0.48 + tileNoise2D(u, v, 20) * 0.14);
          break;
        }
        case "carbon_fiber": {
          const cx = Math.floor(u * 16), cy = Math.floor(v * 16);
          const diag = (cx + cy) % 2;
          const fx = (u * 16) % 1, fy = (v * 16) % 1;
          const sheen = diag ? Math.sin(fx * Math.PI) : Math.sin(fy * Math.PI);
          t = clamp01(0.18 + sheen * 0.72);
          h = t;
          break;
        }
        default: {
          t = tileFbm2D(u, v, 4, 4); h = t;
        }
      }

      height[y * size + x] = h;
      const pIdx = (y * size + x) * 4;
      rgba[pIdx] = Math.round(clamp01(lerp(c2[0], c1[0], t) + glow * 0.35) * 255);
      rgba[pIdx + 1] = Math.round(clamp01(lerp(c2[1], c1[1], t) + glow * 0.28) * 255);
      rgba[pIdx + 2] = Math.round(clamp01(lerp(c2[2], c1[2], t) + glow * 0.22) * 255);
      rgba[pIdx + 3] = 255;
    }
  }

  if (decal) applyDecalToMaps(rgba, height, size, decal);

  // Sobel Tangent-Space Normal Map + glTF MetallicRoughness Map (G=rough, B=metal)
  const normalRGBA = new Uint8Array(size * size * 4);
  const mrRGBA = new Uint8Array(size * size * 4);
  const bumpStrength = kind === "skin" ? 0.9 : kind === "metal" ? 0.75 : kind === "rusted_metal" ? 1.25 : kind === "scratched_paint" ? 0.95 : kind === "duct_tape" ? 1.05 : kind === "carbon_fiber" ? 1.4 : 1.5;
  const hAt = (x, y) => height[((y + size) % size) * size + ((x + size) % size)];
  const mByte = Math.round(clamp01(baseMetal) * 255);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = hAt(x - 1, y - 1), tc = hAt(x, y - 1), tr = hAt(x + 1, y - 1);
      const ml = hAt(x - 1, y),                          mr = hAt(x + 1, y);
      const bl = hAt(x - 1, y + 1), bc = hAt(x, y + 1), br = hAt(x + 1, y + 1);
      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * bumpStrength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * bumpStrength;
      const dz = 1.0;
      const inv = 1 / Math.hypot(dx, dy, dz);
      const pIdx = (y * size + x) * 4;
      normalRGBA[pIdx] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      normalRGBA[pIdx + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      normalRGBA[pIdx + 2] = Math.round((dz * inv * 0.5 + 0.5) * 255);
      normalRGBA[pIdx + 3] = 255;

      const rVar = clamp01(baseRough + (0.5 - height[y * size + x]) * 0.22);
      mrRGBA[pIdx] = 255;
      mrRGBA[pIdx + 1] = Math.round(rVar * 255);
      mrRGBA[pIdx + 2] = mByte;
      mrRGBA[pIdx + 3] = 255;
    }
  }
  return { size, rgba, normalRGBA, mrRGBA };
}

function generateUVs(positions, normals, scale = 1, mode = "box") {
  const count = positions.length / 3;
  const uvs = new Array(count * 2);
  if (mode === "cylindrical" || mode === "spherical") {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < count; i++) {
      minX = Math.min(minX, positions[i * 3]); maxX = Math.max(maxX, positions[i * 3]);
      minY = Math.min(minY, positions[i * 3 + 1]); maxY = Math.max(maxY, positions[i * 3 + 1]);
      minZ = Math.min(minZ, positions[i * 3 + 2]); maxZ = Math.max(maxZ, positions[i * 3 + 2]);
    }
    const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
    for (let i = 0; i < count; i++) {
      const dx = positions[i * 3] - cx, dy = positions[i * 3 + 1] - cy, dz = positions[i * 3 + 2] - cz;
      const u = (Math.atan2(dx, dz) / (Math.PI * 2) + 0.5);
      const v = mode === "spherical"
        ? (Math.acos(Math.max(-1, Math.min(1, dy / (Math.hypot(dx, dy, dz) || 1)))) / Math.PI)
        : (dy * 0.5 + 0.5);
      uvs[i * 2] = u * scale;
      uvs[i * 2 + 1] = v * scale;
    }
    return uvs;
  }
  for (let i = 0; i < count; i++) {
    const px = positions[i * 3], py = positions[i * 3 + 1], pz = positions[i * 3 + 2];
    const ax = Math.abs(normals[i * 3]), ay = Math.abs(normals[i * 3 + 1]), az = Math.abs(normals[i * 3 + 2]);
    let u, v;
    if (ax >= ay && ax >= az) { u = pz; v = py; }
    else if (ay >= ax && ay >= az) { u = px; v = pz; }
    else { u = px; v = py; }
    uvs[i * 2] = u * scale;
    uvs[i * 2 + 1] = v * scale;
  }
  return uvs;
}

// ============================================================================
// Geometry Generators (12 Parametric + Organic SDF Shapes)
// ============================================================================

function signedArea2D(pts) {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}
function pointInTri2D(p, a, b, c) {
  const cr = (o, x, y) => (x[0] - o[0]) * (y[1] - o[1]) - (x[1] - o[1]) * (y[0] - o[0]);
  return cr(a, b, p) >= -1e-9 && cr(b, c, p) >= -1e-9 && cr(c, a, p) >= -1e-9;
}
function earClip2D(rawPts) {
  const pts = rawPts.map((p) => [Number(p[0]), Number(p[1])]);
  if (pts.length < 3) return { pts, tris: [] };
  if (signedArea2D(pts) < 0) pts.reverse();
  const avail = pts.map((_, i) => i), tris = [];
  let guard = 0;
  while (avail.length > 3 && guard++ < 2000) {
    let clipped = false;
    for (let i = 0; i < avail.length; i++) {
      const iP = avail[(i - 1 + avail.length) % avail.length];
      const iC = avail[i], iN = avail[(i + 1) % avail.length];
      const a = pts[iP], b = pts[iC], c = pts[iN];
      if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) <= 1e-9) continue;
      let inside = false;
      for (let j = 0; j < avail.length; j++) {
        const idx = avail[j];
        if (idx === iP || idx === iC || idx === iN) continue;
        if (pointInTri2D(pts[idx], a, b, c)) { inside = true; break; }
      }
      if (!inside) { tris.push([iP, iC, iN]); avail.splice(i, 1); clipped = true; break; }
    }
    if (!clipped) break;
  }
  if (avail.length === 3) tris.push([avail[0], avail[1], avail[2]]);
  return { pts, tris };
}

function makeBox(params = {}) {
  const w = Math.max(0.001, Number(params.width ?? 1));
  const h = Math.max(0.001, Number(params.height ?? 1));
  const d = Math.max(0.001, Number(params.depth ?? 1));
  const bevel = Math.max(0, Math.min(Number(params.bevel ?? 0), Math.min(w, h, d) * 0.42));
  if (bevel > 1e-4) {
    const hw = w / 2, hh = h / 2;
    return makeExtrude({
      points: [
        [-hw + bevel, -hh], [hw - bevel, -hh], [hw, -hh + bevel], [hw, hh - bevel],
        [hw - bevel, hh], [-hw + bevel, hh], [-hw, hh - bevel], [-hw, -hh + bevel],
      ],
      depth: Math.max(0.001, d - bevel * 2),
      bevel,
    });
  }
  const hw = w / 2, hh = h / 2, hd = d / 2;
  const positions = [], normals = [], indices = [];
  const faces = [
    { n: [0, 0, 1],  v: [[-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd]] },
    { n: [0, 0, -1], v: [[hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd]] },
    { n: [1, 0, 0],  v: [[hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd]] },
    { n: [-1, 0, 0], v: [[-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd]] },
    { n: [0, 1, 0],  v: [[-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd], [-hw, hh, -hd]] },
    { n: [0, -1, 0], v: [[-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]] },
  ];
  faces.forEach((f, idx) => {
    const base = idx * 4;
    f.v.forEach((p) => { positions.push(p[0], p[1], p[2]); normals.push(f.n[0], f.n[1], f.n[2]); });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
  return { positions, normals, indices };
}

function makeCylinder(params = {}) {
  const rTop = Math.max(0, Number(params.radiusTop ?? params.radius ?? 0.5));
  const rBot = Math.max(0, Number(params.radiusBottom ?? params.radius ?? 0.5));
  const h = Math.max(0.001, Number(params.height ?? 1));
  const segs = Math.max(3, Math.min(128, Math.round(Number(params.segments ?? params.sides ?? 24))));
  const openEnded = Boolean(params.openEnded ?? false);
  const hh = h / 2;
  const positions = [], indices = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    positions.push(ca * rBot, -hh, sa * rBot);
    positions.push(ca * rTop, hh, sa * rTop);
  }
  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const b0 = i * 2, t0 = b0 + 1, b1 = next * 2, t1 = b1 + 1;
    indices.push(b0, t0, t1, b0, t1, b1);
  }
  const normals = computeSmoothNormals(positions, indices);
  if (!openEnded) {
    if (rBot > 1e-6) {
      const cIdx = positions.length / 3;
      positions.push(0, -hh, 0); normals.push(0, -1, 0);
      const rs = positions.length / 3;
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        positions.push(Math.cos(a) * rBot, -hh, Math.sin(a) * rBot);
        normals.push(0, -1, 0);
      }
      for (let i = 0; i < segs; i++) indices.push(cIdx, rs + i, rs + ((i + 1) % segs));
    }
    if (rTop > 1e-6) {
      const cIdx = positions.length / 3;
      positions.push(0, hh, 0); normals.push(0, 1, 0);
      const rs = positions.length / 3;
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        positions.push(Math.cos(a) * rTop, hh, Math.sin(a) * rTop);
        normals.push(0, 1, 0);
      }
      for (let i = 0; i < segs; i++) indices.push(cIdx, rs + ((i + 1) % segs), rs + i);
    }
  }
  return { positions, normals, indices };
}

function makeSphere(params = {}) {
  const r = Math.max(0.001, Number(params.radius ?? 0.5));
  const wSeg = Math.max(6, Math.min(96, Math.round(Number(params.widthSegments ?? 28))));
  const hSeg = Math.max(4, Math.min(64, Math.round(Number(params.heightSegments ?? 18))));
  const sx = Number(params.scaleX ?? 1), sy = Number(params.scaleY ?? 1), sz = Number(params.scaleZ ?? 1);
  const positions = [], normals = [], indices = [];
  for (let y = 0; y <= hSeg; y++) {
    const phi = (y / hSeg) * Math.PI;
    const sp = Math.sin(phi), cp = Math.cos(phi);
    for (let x = 0; x <= wSeg; x++) {
      const theta = (x / wSeg) * Math.PI * 2;
      const nx = -Math.cos(theta) * sp, ny = cp, nz = Math.sin(theta) * sp;
      positions.push(nx * r * sx, ny * r * sy, nz * r * sz);
      const nn = v3.norm([nx / sx, ny / sy, nz / sz]);
      normals.push(nn[0], nn[1], nn[2]);
    }
  }
  const stride = wSeg + 1;
  for (let y = 0; y < hSeg; y++) {
    for (let x = 0; x < wSeg; x++) {
      const a = y * stride + x, b = a + 1, c = a + stride, d = c + 1;
      if (y !== 0) indices.push(a, c, b);
      if (y !== hSeg - 1) indices.push(b, c, d);
    }
  }
  return { positions, normals, indices };
}

function makeTorus(params = {}) {
  const R = Math.max(0.01, Number(params.radius ?? 0.5));
  const tube = Math.max(0.002, Number(params.tube ?? 0.12));
  const rSeg = Math.max(4, Math.min(64, Math.round(Number(params.radialSegments ?? 18))));
  const tSeg = Math.max(6, Math.min(96, Math.round(Number(params.tubularSegments ?? 36))));
  const positions = [], normals = [], indices = [];
  for (let j = 0; j <= rSeg; j++) {
    const v = (j / rSeg) * Math.PI * 2;
    const cv = Math.cos(v), sv = Math.sin(v);
    for (let i = 0; i <= tSeg; i++) {
      const u = (i / tSeg) * Math.PI * 2;
      const cu = Math.cos(u), su = Math.sin(u);
      positions.push((R + tube * cv) * cu, tube * sv, (R + tube * cv) * su);
      const nn = v3.norm([cv * cu, sv, cv * su]);
      normals.push(nn[0], nn[1], nn[2]);
    }
  }
  const stride = tSeg + 1;
  for (let j = 0; j < rSeg; j++) {
    for (let i = 0; i < tSeg; i++) {
      const a = j * stride + i, b = a + stride, c = b + 1, d = a + 1;
      indices.push(a, d, b, b, d, c);
    }
  }
  return { positions, normals, indices };
}

function makeLathe(params = {}) {
  const pts = Array.isArray(params.points) && params.points.length >= 2
    ? params.points : [[0, 0], [0.4, 0], [0.5, 0.3], [0.35, 0.8], [0.2, 1.0], [0, 1.0]];
  const segs = Math.max(3, Math.min(128, Math.round(Number(params.segments ?? 28))));
  const positions = [], indices = [];
  for (let s = 0; s <= segs; s++) {
    const a = (s / segs) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    for (let p = 0; p < pts.length; p++) {
      positions.push(Math.max(0, Number(pts[p][0])) * ca, Number(pts[p][1]), Math.max(0, Number(pts[p][0])) * sa);
    }
  }
  const stride = pts.length;
  for (let s = 0; s < segs; s++) {
    for (let p = 0; p < stride - 1; p++) {
      const a = s * stride + p, b = (s + 1) * stride + p, c = b + 1, d = a + 1;
      indices.push(a, d, b, b, d, c);
    }
  }
  const first = pts[0], last = pts[pts.length - 1];
  if (Number(first[0]) > 1e-4) {
    const cIdx = positions.length / 3;
    positions.push(0, Number(first[1]), 0);
    for (let s = 0; s < segs; s++) indices.push(cIdx, s * stride, (s + 1) * stride);
  }
  if (Number(last[0]) > 1e-4) {
    const cIdx = positions.length / 3;
    positions.push(0, Number(last[1]), 0);
    const off = stride - 1;
    for (let s = 0; s < segs; s++) indices.push(cIdx, (s + 1) * stride + off, s * stride + off);
  }
  return { positions, normals: computeSmoothNormals(positions, indices), indices };
}

function bridgeHoles2D(outerRaw, holesRaw) {
  let outer = outerRaw.map((p) => [Number(p[0]), Number(p[1])]);
  if (signedArea2D(outer) < 0) outer.reverse();
  if (!Array.isArray(holesRaw) || holesRaw.length === 0) return outer;
  const holes = holesRaw
    .filter((h) => Array.isArray(h) && h.length >= 3)
    .map((h) => {
      const hp = h.map((p) => [Number(p[0]), Number(p[1])]);
      if (signedArea2D(hp) > 0) hp.reverse(); // CW winding for hole
      let maxX = -Infinity, maxIdx = 0;
      for (let i = 0; i < hp.length; i++) {
        if (hp[i][0] > maxX) { maxX = hp[i][0]; maxIdx = i; }
      }
      return { hp, maxX, maxIdx };
    })
    .sort((a, b) => b.maxX - a.maxX);
  for (const { hp, maxIdx } of holes) {
    const H = hp[maxIdx];
    let bestIdx = 0, bestDist = Infinity;
    for (let i = 0; i < outer.length; i++) {
      const O = outer[i];
      if (O[0] < H[0] - 1e-6) continue;
      const d = Math.hypot(O[0] - H[0], O[1] - H[1]);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    const rotHole = [];
    for (let i = 0; i < hp.length; i++) rotHole.push(hp[(maxIdx + i) % hp.length]);
    rotHole.push(hp[maxIdx]);
    outer = [
      ...outer.slice(0, bestIdx + 1),
      ...rotHole,
      outer[bestIdx],
      ...outer.slice(bestIdx + 1),
    ];
  }
  return outer;
}

function makeExtrude(params = {}) {
  const rawPts = Array.isArray(params.points) && params.points.length >= 3
    ? params.points : [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  const bridgedPts = Array.isArray(params.holes) && params.holes.length > 0
    ? bridgeHoles2D(rawPts, params.holes) : rawPts;
  const depth = Math.max(0.001, Number(params.depth ?? 0.2));
  const bevel = Math.max(0, Number(params.bevel ?? 0));
  const { pts, tris } = earClip2D(bridgedPts);
  const n = pts.length;
  const cx = pts.reduce((s, p) => s + p[0], 0) / n;
  const cy = pts.reduce((s, p) => s + p[1], 0) / n;
  const shrinkPts = (amt) =>
    pts.map((p) => {
      const dx = p[0] - cx, dy = p[1] - cy, l = Math.hypot(dx, dy);
      if (l < 1e-6) return p;
      const f = Math.max(0.05, (l - amt) / l);
      return [cx + dx * f, cy + dy * f];
    });
  const hd = depth / 2;
  const rings = bevel > 1e-4
    ? [{ z: -(hd + bevel), p: shrinkPts(bevel) }, { z: -hd, p: pts }, { z: hd, p: pts }, { z: hd + bevel, p: shrinkPts(bevel) }]
    : [{ z: -hd, p: pts }, { z: hd, p: pts }];

  const positions = [], indices = [], ringStarts = [];
  for (const r of rings) {
    ringStarts.push(positions.length / 3);
    for (let i = 0; i < n; i++) positions.push(r.p[i][0], r.p[i][1], r.z);
  }
  for (let r = 0; r < rings.length - 1; r++) {
    const s0 = ringStarts[r], s1 = ringStarts[r + 1];
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      indices.push(s0 + i, s1 + i, s0 + next, s0 + next, s1 + i, s1 + next);
    }
  }
  const fStart = positions.length / 3, fRing = rings[rings.length - 1];
  for (let i = 0; i < n; i++) positions.push(fRing.p[i][0], fRing.p[i][1], fRing.z);
  for (const t of tris) indices.push(fStart + t[0], fStart + t[1], fStart + t[2]);

  const bStart = positions.length / 3, bRing = rings[0];
  for (let i = 0; i < n; i++) positions.push(bRing.p[i][0], bRing.p[i][1], bRing.z);
  for (const t of tris) indices.push(bStart + t[0], bStart + t[2], bStart + t[1]);

  return { positions, normals: computeSmoothNormals(positions, indices), indices };
}

function makeSweep(params = {}) {
  const path = Array.isArray(params.path) && params.path.length >= 2
    ? params.path : [[0, 0, 0], [0, 0.5, 0], [0.25, 1.0, 0]];
  const rStart = Math.max(0.002, Number(params.radius ?? 0.1));
  const rEnd = Math.max(0.002, Number(params.radiusEnd ?? rStart));
  const segs = Math.max(4, Math.min(64, Math.round(Number(params.segments ?? 14))));
  const positions = [], indices = [];
  for (let i = 0; i < path.length; i++) {
    const t = i / (path.length - 1);
    const r = lerp(rStart, rEnd, t);
    const curr = path[i], prev = path[Math.max(0, i - 1)], next = path[Math.min(path.length - 1, i + 1)];
    const tangent = v3.norm(v3.sub(next, prev));
    const upRef = Math.abs(tangent[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const side = v3.norm(v3.cross(tangent, upRef));
    const up = v3.norm(v3.cross(side, tangent));
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      positions.push(
        curr[0] + (side[0] * ca + up[0] * sa) * r,
        curr[1] + (side[1] * ca + up[1] * sa) * r,
        curr[2] + (side[2] * ca + up[2] * sa) * r
      );
    }
  }
  for (let i = 0; i < path.length - 1; i++) {
    const s0 = i * segs, s1 = (i + 1) * segs;
    for (let s = 0; s < segs; s++) {
      const next = (s + 1) % segs;
      indices.push(s0 + s, s0 + next, s1 + s, s0 + next, s1 + next, s1 + s);
    }
  }
  const sC = positions.length / 3;
  positions.push(path[0][0], path[0][1], path[0][2]);
  for (let s = 0; s < segs; s++) indices.push(sC, (s + 1) % segs, s);
  const eC = positions.length / 3, lI = path.length - 1, lR = lI * segs;
  positions.push(path[lI][0], path[lI][1], path[lI][2]);
  for (let s = 0; s < segs; s++) indices.push(eC, lR + s, lR + ((s + 1) % segs));
  return { positions, normals: computeSmoothNormals(positions, indices), indices };
}

function makeGear(params = {}) {
  const teeth = Math.max(4, Math.min(48, Math.round(Number(params.teeth ?? 12))));
  const outerR = Math.max(0.05, Number(params.outerRadius ?? 0.55));
  const rootR = Math.max(0.02, Number(params.rootRadius ?? outerR * 0.78));
  const depth = Math.max(0.01, Number(params.depth ?? 0.14));
  const bevel = Math.max(0, Number(params.bevel ?? 0.015));
  const pts = [], step = (Math.PI * 2) / teeth;
  for (let i = 0; i < teeth; i++) {
    const a0 = i * step;
    pts.push([Math.cos(a0) * rootR, Math.sin(a0) * rootR]);
    pts.push([Math.cos(a0 + step * 0.18) * outerR, Math.sin(a0 + step * 0.18) * outerR]);
    pts.push([Math.cos(a0 + step * 0.42) * outerR, Math.sin(a0 + step * 0.42) * outerR]);
    pts.push([Math.cos(a0 + step * 0.6) * rootR, Math.sin(a0 + step * 0.6) * rootR]);
  }
  return makeExtrude({ points: pts, depth, bevel });
}

function makeArch(params = {}) {
  const outerR = Math.max(0.05, Number(params.outerRadius ?? 0.6));
  const innerR = Math.max(0.01, Math.min(outerR * 0.96, Number(params.innerRadius ?? outerR * 0.72)));
  const startDeg = Number(params.startAngle ?? 0), endDeg = Number(params.endAngle ?? 180);
  const segs = Math.max(6, Math.min(64, Math.round(Number(params.segments ?? 24))));
  const depth = Math.max(0.01, Number(params.depth ?? 0.15)), bevel = Math.max(0, Number(params.bevel ?? 0.015));
  const pts = [];
  for (let i = 0; i <= segs; i++) {
    const a = degToRad(lerp(startDeg, endDeg, i / segs));
    pts.push([Math.cos(a) * outerR, Math.sin(a) * outerR]);
  }
  for (let i = segs; i >= 0; i--) {
    const a = degToRad(lerp(startDeg, endDeg, i / segs));
    pts.push([Math.cos(a) * innerR, Math.sin(a) * innerR]);
  }
  return makeExtrude({ points: pts, depth, bevel });
}

// ============================================================================
// Pure-JS Organic SDF Sculpting Engine (Surface Nets + Smooth Union/Subtract)
// ============================================================================

function smin(a, b, k) {
  if (k <= 1e-6) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}
function smax(a, b, k) { return -smin(-a, -b, k); }

function evalSDFOp(x, y, z, op) {
  const t = String(op.type || "sphere").toLowerCase();
  if (t === "sphere") {
    const p = op.center || [0, 0, 0];
    return Math.hypot(x - p[0], y - p[1], z - p[2]) - Number(op.radius ?? 0.3);
  }
  if (t === "ellipsoid") {
    const p = op.center || [0, 0, 0], r = op.radii || [0.3, 0.3, 0.3];
    const qx = x - p[0], qy = y - p[1], qz = z - p[2];
    const k0 = Math.hypot(qx / r[0], qy / r[1], qz / r[2]);
    if (k0 < 1e-6) return -Math.min(r[0], r[1], r[2]);
    const k1 = Math.hypot(qx / (r[0] * r[0]), qy / (r[1] * r[1]), qz / (r[2] * r[2]));
    return (k0 * (k0 - 1)) / Math.max(k1, 1e-6);
  }
  if (t === "capsule") {
    const a = op.a || [0, 0, 0], b = op.b || [0, 0.5, 0];
    const r1 = Number(op.radius ?? op.r1 ?? 0.1), r2 = Number(op.radiusEnd ?? op.r2 ?? r1);
    const pax = x - a[0], pay = y - a[1], paz = z - a[2];
    const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
    const baDot = bax * bax + bay * bay + baz * baz;
    const h = baDot > 1e-8 ? Math.max(0, Math.min(1, (pax * bax + pay * bay + paz * baz) / baDot)) : 0;
    return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - lerp(r1, r2, h);
  }
  if (t === "roundbox" || t === "box") {
    const p = op.center || [0, 0, 0], sz = op.size || [0.5, 0.5, 0.5], rad = Number(op.roundness ?? op.radius ?? 0.05);
    const qx = Math.abs(x - p[0]) - Math.max(0.001, sz[0] * 0.5 - rad);
    const qy = Math.abs(y - p[1]) - Math.max(0.001, sz[1] * 0.5 - rad);
    const qz = Math.abs(z - p[2]) - Math.max(0.001, sz[2] * 0.5 - rad);
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - rad;
  }
  if (t === "torus") {
    const p = op.center || [0, 0, 0], R = Number(op.radius ?? 0.35), r = Number(op.tube ?? 0.08);
    return Math.hypot(Math.hypot(x - p[0], z - p[2]) - R, y - p[1]) - r;
  }
  return 100;
}

function expandSplineOps(rawOps) {
  const out = [];
  for (const op of rawOps) {
    if (String(op.type || "").toLowerCase() === "spline" && Array.isArray(op.points) && op.points.length >= 2) {
      const pts = op.points;
      const samples = Math.max(2, Math.min(20, Math.round(Number(op.samples ?? Math.max(4, pts.length * 3)))));
      const r1 = Number(op.radius ?? op.r1 ?? 0.03), r2 = Number(op.radiusEnd ?? op.r2 ?? r1);
      const catmull = (p0, p1, p2, p3, t) => {
        const t2 = t * t, t3 = t2 * t;
        return [0, 1, 2].map((k) =>
          0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)
        );
      };
      const sampled = [];
      for (let i = 0; i < samples; i++) {
        const u = (i / (samples - 1)) * (pts.length - 1);
        const seg = Math.min(pts.length - 2, Math.floor(u));
        const t = u - seg;
        const p0 = pts[Math.max(0, seg - 1)], p1 = pts[seg], p2 = pts[seg + 1], p3 = pts[Math.min(pts.length - 1, seg + 2)];
        sampled.push(catmull(p0, p1, p2, p3, t));
      }
      for (let i = 0; i < sampled.length - 1; i++) {
        const t0 = i / (sampled.length - 1), t1 = (i + 1) / (sampled.length - 1);
        out.push({
          ...op,
          type: "capsule",
          a: sampled[i],
          b: sampled[i + 1],
          r1: lerp(r1, r2, t0),
          r2: lerp(r1, r2, t1),
        });
      }
    } else {
      out.push(op);
    }
  }
  return out;
}

function makeSDF(params = {}) {
  const ops = Array.isArray(params.ops) ? expandSplineOps(params.ops) : [];
  if (ops.length === 0) return makeSphere({ radius: 0.4 });
  const defaultSmooth = Math.max(0, Number(params.smooth ?? 0.08));
  const field = (x, y, z) => {
    let d = evalSDFOp(x, y, z, ops[0]);
    for (let i = 1; i < ops.length; i++) {
      const op = ops[i], di = evalSDFOp(x, y, z, op), k = Number(op.smooth ?? defaultSmooth);
      const mode = String(op.blend || "smooth_union").toLowerCase();
      if (mode === "union") d = Math.min(d, di);
      else if (mode === "subtract") d = Math.max(d, -di);
      else if (mode === "smooth_subtract") d = smax(d, -di, k);
      else if (mode === "intersect") d = Math.max(d, di);
      else d = smin(d, di, k);
    }
    return d;
  };
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const expand = (x, y, z, r) => {
    minX = Math.min(minX, x - r); maxX = Math.max(maxX, x + r);
    minY = Math.min(minY, y - r); maxY = Math.max(maxY, y + r);
    minZ = Math.min(minZ, z - r); maxZ = Math.max(maxZ, z + r);
  };
  for (const op of ops) {
    const t = String(op.type || "sphere").toLowerCase(), pad = Number(op.smooth ?? defaultSmooth) * 0.65;
    if (t === "sphere") { const p = op.center || [0, 0, 0]; expand(p[0], p[1], p[2], Number(op.radius ?? 0.3) + pad); }
    else if (t === "ellipsoid") { const p = op.center || [0, 0, 0], r = op.radii || [0.3, 0.3, 0.3]; expand(p[0], p[1], p[2], Math.max(...r) + pad); }
    else if (t === "capsule") {
      const a = op.a || [0, 0, 0], b = op.b || [0, 0.5, 0];
      const r = Math.max(Number(op.radius ?? op.r1 ?? 0.1), Number(op.radiusEnd ?? op.r2 ?? 0.1)) + pad;
      expand(a[0], a[1], a[2], r); expand(b[0], b[1], b[2], r);
    } else if (t === "roundbox" || t === "box") {
      const p = op.center || [0, 0, 0], sz = op.size || [0.5, 0.5, 0.5];
      expand(p[0], p[1], p[2], Math.max(...sz) * 0.5 + pad);
    } else if (t === "torus") {
      const p = op.center || [0, 0, 0];
      expand(p[0], p[1], p[2], Number(op.radius ?? 0.35) + Number(op.tube ?? 0.08) + pad);
    }
  }
  const margin = Math.max(maxX - minX, maxY - minY, maxZ - minZ) * 0.08;
  minX -= margin; maxX += margin; minY -= margin; maxY += margin; minZ -= margin; maxZ += margin;

  const res = Math.max(16, Math.min(88, Math.round(Number(params.resolution ?? 40))));
  const h = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 0.01) / res;
  const nx = Math.max(4, Math.ceil((maxX - minX) / h) + 2);
  const ny = Math.max(4, Math.ceil((maxY - minY) / h) + 2);
  const nz = Math.max(4, Math.ceil((maxZ - minZ) / h) + 2);

  const grid = new Float32Array(nx * ny * nz);
  const idxOf = (ix, iy, iz) => ix + nx * (iy + ny * iz);
  for (let iz = 0; iz < nz; iz++) {
    const z = minZ + iz * h;
    for (let iy = 0; iy < ny; iy++) {
      const y = minY + iy * h;
      for (let ix = 0; ix < nx; ix++) grid[idxOf(ix, iy, iz)] = field(minX + ix * h, y, z);
    }
  }

  const CUBE_EDGES = [[0,1],[1,3],[3,2],[2,0],[4,5],[5,7],[7,6],[6,4],[0,4],[1,5],[2,6],[3,7]];
  const cellVert = new Int32Array(nx * ny * nz).fill(-1);
  const positions = [], normals = [], colors = [], indices = [];
  const aoStrength = clamp01(params.aoStrength ?? 0.65);
  const baseTint = [1, 1, 1];
  const colorOps = ops
    .filter((o) => typeof o.color === "string")
    .map((o) => ({
      op: o,
      rgb: parseHexColorSRGB(o.color, [1, 1, 1]),
      falloff: Math.max(0.02, Number(o.colorRadius ?? 0.14)),
      weight: clamp01(o.colorWeight ?? 0.65),
    }));
  const eps = h * 0.4;
  const grad = (x, y, z) => {
    const gx = field(x + eps, y, z) - field(x - eps, y, z);
    const gy = field(x, y + eps, z) - field(x, y - eps, z);
    const gz = field(x, y, z + eps) - field(x, y, z - eps);
    const l = Math.hypot(gx, gy, gz);
    return l > 1e-8 ? [gx / l, gy / l, gz / l] : [0, 1, 0];
  };

  for (let iz = 0; iz < nz - 1; iz++) {
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let ix = 0; ix < nx - 1; ix++) {
        const vals = new Float32Array(8);
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = grid[idxOf(ix + (c & 1), iy + ((c >> 1) & 1), iz + ((c >> 2) & 1))];
          vals[c] = v;
          if (v < 0) mask |= (1 << c);
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, cnt = 0;
        for (const [e0, e1] of CUBE_EDGES) {
          const v0 = vals[e0], v1 = vals[e1];
          if ((v0 < 0) === (v1 < 0)) continue;
          const t = v0 / (v0 - v1);
          sx += (e0 & 1) + t * ((e1 & 1) - (e0 & 1));
          sy += ((e0 >> 1) & 1) + t * (((e1 >> 1) & 1) - ((e0 >> 1) & 1));
          sz += ((e0 >> 2) & 1) + t * (((e1 >> 2) & 1) - ((e0 >> 2) & 1));
          cnt++;
        }
        let vx = minX + (ix + sx / cnt) * h, vy = minY + (iy + sy / cnt) * h, vz = minZ + (iz + sz / cnt) * h;
        const dv = field(vx, vy, vz);
        let gn = grad(vx, vy, vz);
        const step = Math.max(-h * 0.45, Math.min(h * 0.45, dv));
        vx -= gn[0] * step; vy -= gn[1] * step; vz -= gn[2] * step;
        gn = grad(vx, vy, vz);
        // 5-tap analytical SDF Ambient Occlusion (darkens creases, hollows & gaps)
        let ao = 1.0;
        if (aoStrength > 0.01) {
          let occ = 0, sca = 1.0;
          for (let k = 1; k <= 5; k++) {
            const dist = h * (0.8 + k * 1.45);
            const sample = field(vx + gn[0] * dist, vy + gn[1] * dist, vz + gn[2] * dist);
            occ += Math.max(0, dist - sample) * sca;
            sca *= 0.68;
          }
          ao = Math.max(0.28, Math.min(1.0, 1.0 - occ * aoStrength * 1.9));
        }

        // Blend optional per-op color/crease tint weights
        let cr = baseTint[0], cg = baseTint[1], cb = baseTint[2];
        for (const co of colorOps) {
          const d = Math.abs(evalSDFOp(vx, vy, vz, co.op));
          if (d < co.falloff) {
            const w = Math.pow(1 - d / co.falloff, 1.7) * co.weight;
            cr = lerp(cr, co.rgb[0], w);
            cg = lerp(cg, co.rgb[1], w);
            cb = lerp(cb, co.rgb[2], w);
          }
        }

        cellVert[idxOf(ix, iy, iz)] = positions.length / 3;
        positions.push(vx, vy, vz);
        normals.push(gn[0], gn[1], gn[2]);
        colors.push(clamp01(cr * ao), clamp01(cg * ao), clamp01(cb * ao));
      }
    }
  }
  const pushQuad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) indices.push(a, c, b, a, d, c);
    else indices.push(a, b, c, a, c, d);
  };
  for (let iz = 1; iz < nz - 1; iz++) {
    for (let iy = 1; iy < ny - 1; iy++) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const s0 = grid[idxOf(ix, iy, iz)] < 0;
        if (s0 !== (grid[idxOf(ix + 1, iy, iz)] < 0))
          pushQuad(cellVert[idxOf(ix, iy - 1, iz - 1)], cellVert[idxOf(ix, iy, iz - 1)], cellVert[idxOf(ix, iy, iz)], cellVert[idxOf(ix, iy - 1, iz)], s0);
        if (s0 !== (grid[idxOf(ix, iy + 1, iz)] < 0))
          pushQuad(cellVert[idxOf(ix - 1, iy, iz - 1)], cellVert[idxOf(ix - 1, iy, iz)], cellVert[idxOf(ix, iy, iz)], cellVert[idxOf(ix, iy, iz - 1)], s0);
        if (s0 !== (grid[idxOf(ix, iy, iz + 1)] < 0))
          pushQuad(cellVert[idxOf(ix - 1, iy - 1, iz)], cellVert[idxOf(ix, iy - 1, iz)], cellVert[idxOf(ix, iy, iz)], cellVert[idxOf(ix - 1, iy, iz)], s0);
      }
    }
  }
  return { positions, normals, colors, indices };
}

function generateRawGeometry(shape, params) {
  switch (String(shape || "box").toLowerCase()) {
    case "box":      return makeBox(params);
    case "cylinder": return makeCylinder(params);
    case "cone":     return makeCylinder({ ...params, radiusTop: 0, radiusBottom: params.radius ?? params.radiusBottom ?? 0.5 });
    case "prism":    return makeCylinder({ ...params, segments: params.sides ?? params.segments ?? 6 });
    case "sphere":   return makeSphere(params);
    case "torus":    return makeTorus(params);
    case "lathe":    return makeLathe(params);
    case "extrude":  return makeExtrude(params);
    case "sweep":    return makeSweep(params);
    case "gear":     return makeGear(params);
    case "arch":     return makeArch(params);
    case "sdf":      return makeSDF(params);
    default:
      throw new Error(`Unsupported shape "${shape}". Use: box, cylinder, cone, prism, sphere, torus, lathe, extrude, sweep, gear, arch, sdf.`);
  }
}

// ============================================================================
// Detail Modifiers: Subdivision, 3D Noise Displacement, Bend/Twist/Taper
// ============================================================================

function subdivideAndSmooth(raw, levels = 1) {
  let positions = raw.positions.slice();
  let indices = raw.indices.slice();
  const lvl = Math.max(0, Math.min(2, Math.round(Number(levels))));

  for (let pass = 0; pass < lvl; pass++) {
    if (indices.length / 3 > 16000) break; // safety guard for Worker CPU
    const edgeMid = new Map();
    const newIndices = [];

    const getMid = (a, b) => {
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (edgeMid.has(k)) return edgeMid.get(k);
      const ia = a * 3, ib = b * 3;
      const idx = positions.length / 3;
      positions.push(
        (positions[ia] + positions[ib]) * 0.5,
        (positions[ia + 1] + positions[ib + 1]) * 0.5,
        (positions[ia + 2] + positions[ib + 2]) * 0.5
      );
      edgeMid.set(k, idx);
      return idx;
    };

    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const ab = getMid(a, b), bc = getMid(b, c), ca = getMid(c, a);
      newIndices.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    indices = newIndices;

    // Gentle Laplacian relaxation for organic smoothness without losing volume
    const vCount = positions.length / 3;
    const sum = new Float32Array(positions.length);
    const cnt = new Uint16Array(vCount);
    for (let i = 0; i < indices.length; i += 3) {
      const tri = [indices[i], indices[i + 1], indices[i + 2]];
      for (let e = 0; e < 3; e++) {
        const u = tri[e], v = tri[(e + 1) % 3];
        sum[u * 3] += positions[v * 3]; sum[u * 3 + 1] += positions[v * 3 + 1]; sum[u * 3 + 2] += positions[v * 3 + 2]; cnt[u]++;
        sum[v * 3] += positions[u * 3]; sum[v * 3 + 1] += positions[u * 3 + 1]; sum[v * 3 + 2] += positions[u * 3 + 2]; cnt[v]++;
      }
    }
    const alpha = 0.35;
    for (let i = 0; i < vCount; i++) {
      if (cnt[i] === 0) continue;
      positions[i * 3] = lerp(positions[i * 3], sum[i * 3] / cnt[i], alpha);
      positions[i * 3 + 1] = lerp(positions[i * 3 + 1], sum[i * 3 + 1] / cnt[i], alpha);
      positions[i * 3 + 2] = lerp(positions[i * 3 + 2], sum[i * 3 + 2] / cnt[i], alpha);
    }
  }
  return { positions, normals: computeSmoothNormals(positions, indices), indices };
}

function applyDeform(raw, deform) {
  if (!deform) return raw;
  const twistDeg = Number(deform.twist ?? 0);
  const bendDeg = Number(deform.bend ?? 0);
  const taper = Number(deform.taper ?? 0);
  if (Math.abs(twistDeg) < 1e-4 && Math.abs(bendDeg) < 1e-4 && Math.abs(taper) < 1e-4) return raw;

  const positions = raw.positions.slice();
  let minY = Infinity, maxY = -Infinity;
  for (let i = 1; i < positions.length; i += 3) {
    if (positions[i] < minY) minY = positions[i];
    if (positions[i] > maxY) maxY = positions[i];
  }
  const spanY = Math.max(1e-4, maxY - minY);

  for (let i = 0; i < positions.length; i += 3) {
    let x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const t = (y - minY) / spanY; // 0..1
    const tc = t - 0.5;
    if (Math.abs(taper) > 1e-4) {
      const f = Math.max(0.1, 1 + taper * tc);
      x *= f; z *= f;
    }
    if (Math.abs(twistDeg) > 1e-4) {
      const a = degToRad(twistDeg) * tc;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = x * ca - z * sa, nz = x * sa + z * ca;
      x = nx; z = nz;
    }
    if (Math.abs(bendDeg) > 1e-4) {
      const a = degToRad(bendDeg) * tc;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = x * ca - (y - minY - spanY * 0.5) * sa;
      const ny = x * sa + (y - minY - spanY * 0.5) * ca + minY + spanY * 0.5;
      x = nx; y = ny;
    }
    positions[i] = x; positions[i + 1] = y; positions[i + 2] = z;
  }
  return { positions, normals: computeSmoothNormals(positions, raw.indices), colors: raw.colors, indices: raw.indices };
}

function applyDisplace(raw, displace) {
  if (!displace || Number(displace.strength ?? 0) === 0) return raw;
  const strength = Number(displace.strength ?? 0.03);
  const scale = Math.max(0.1, Number(displace.scale ?? 4.0));
  const octaves = Math.max(1, Math.min(5, Math.round(Number(displace.octaves ?? 3))));
  const positions = raw.positions.slice();
  const normals = raw.normals;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const n = (fbm3D(x * scale, y * scale, z * scale, octaves) - 0.5) * 2 * strength;
    positions[i] += normals[i] * n;
    positions[i + 1] += normals[i + 1] * n;
    positions[i + 2] += normals[i + 2] * n;
  }
  return { positions, normals: computeSmoothNormals(positions, raw.indices), colors: raw.colors, indices: raw.indices };
}

// ============================================================================
// Scene Assembly & Validation
// ============================================================================

function computeBounds(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return {
    min: [round4(minX), round4(minY), round4(minZ)],
    max: [round4(maxX), round4(maxY), round4(maxZ)],
    size: [round4(maxX - minX), round4(maxY - minY), round4(maxZ - minZ)],
    center: [round4((minX + maxX) / 2), round4((minY + maxY) / 2), round4((minZ + maxZ) / 2)],
  };
}

function transformRaw(raw, pos, rotDeg, scl, uvScale, uvMode = "box", mirrorAxis = null) {
  const xform = buildTransformMatrix(pos, rotDeg, scl);
  const positions = new Array(raw.positions.length);
  const normals = new Array(raw.normals.length);
  for (let i = 0; i < raw.positions.length; i += 3) {
    let p = xform.pos([raw.positions[i], raw.positions[i + 1], raw.positions[i + 2]]);
    let n = xform.norm([raw.normals[i], raw.normals[i + 1], raw.normals[i + 2]]);
    if (mirrorAxis === "x") { p = [-p[0], p[1], p[2]]; n = [-n[0], n[1], n[2]]; }
    if (mirrorAxis === "y") { p = [p[0], -p[1], p[2]]; n = [n[0], -n[1], n[2]]; }
    if (mirrorAxis === "z") { p = [p[0], p[1], -p[2]]; n = [n[0], n[1], -n[2]]; }
    positions[i] = p[0]; positions[i + 1] = p[1]; positions[i + 2] = p[2];
    normals[i] = n[0]; normals[i + 1] = n[1]; normals[i + 2] = n[2];
  }
  const indices = raw.indices.slice();
  if (mirrorAxis) {
    for (let i = 0; i < indices.length; i += 3) { const tmp = indices[i + 1]; indices[i + 1] = indices[i + 2]; indices[i + 2] = tmp; }
  }
  const uvs = generateUVs(positions, normals, uvScale, uvMode);
  return { positions, normals, uvs, colors: raw.colors ? raw.colors.slice() : null, indices, bounds: computeBounds(positions) };
}

function makeMaterialObj(part) {
  const mat = part.material || {};
  const srgb = parseHexColorSRGB(mat.color, [0.78, 0.78, 0.8]);
  const emSrgb = mat.emissive ? parseHexColorSRGB(mat.emissive, [0, 0, 0]) : null;
  const metallic = clamp01(mat.metallic ?? 0.1);
  const roughness = clamp01(mat.roughness ?? 0.55);

  // Auto-pick a tasteful procedural texture so exported .glb files always have real textures!
  let texKind = mat.texture ? String(mat.texture).toLowerCase() : null;
  if (!texKind) {
    if (emSrgb) texKind = "energy";
    else if (metallic >= 0.5) texKind = "metal";
    else if (roughness >= 0.78) texKind = "stone";
    else texKind = "noise";
  }

  const decal = mat.decal && typeof mat.decal === "object" && mat.decal.type ? mat.decal : null;
  const wear = mat.wear && typeof mat.wear === "object" ? mat.wear : null;
  const keyRGB = (c) => c ? c.map((v) => Math.round(v * 255)).join(",") : "";
  const cacheKey = `${texKind}|${keyRGB(srgb)}|${keyRGB(mat.textureColor2 ? parseHexColorSRGB(mat.textureColor2, null) : null)}|${Math.round(roughness * 100)}|${Math.round(metallic * 100)}|${decal ? JSON.stringify(decal) : ""}`;
  return {
    name: mat.name || `${part.name || "part"}_mat`,
    cacheKey,
    colorSRGB: srgb,
    colorLinear: srgb.map(srgbToLinear),
    color2SRGB: mat.textureColor2 ? parseHexColorSRGB(mat.textureColor2, null) : null,
    metallic,
    roughness,
    emissiveSRGB: emSrgb,
    emissiveLinear: emSrgb ? emSrgb.map(srgbToLinear) : null,
    emissiveIntensity: Math.max(0, Number(mat.emissiveIntensity ?? 1.0)),
    opacity: clamp01(mat.opacity ?? 1.0),
    doubleSided: Boolean(mat.doubleSided ?? false),
    textureKind: texKind,
    decal,
    wear,
    uvMode: String(mat.uvMode || "box").toLowerCase(),
    normalStrength: clamp01(mat.normalStrength ?? 0.75),
    textureScale: Math.max(0.05, Number(mat.textureScale ?? 1.2)),
    textureRGBA: null,
    normalRGBA: null,
    mrRGBA: null,
    textureSize: 128,
    texturePNG: null,
    normalPNG: null,
    mrPNG: null,
  };
}

function expandPart(part) {
  if (part.shape === "assembly") {
    const out = [];
    for (const sub of expandAssemblyPart(part)) out.push(...expandPart(sub));
    return out;
  }
  if (part.shape === "csg") {
    const baseOp = part.params?.base || { type: "roundBox", size: [1, 1, 1], radius: 0.04, center: [0, 0, 0] };
    const cuts = Array.isArray(part.params?.cutouts) ? part.params.cutouts.map((c) => ({ ...c, blend: c.blend || "subtract" })) : [];
    return expandPart({ ...part, shape: "sdf", params: { resolution: part.params?.resolution ?? 40, smooth: part.params?.smooth ?? 0.02, ops: [baseOp, ...cuts] } });
  }
  let raw = generateRawGeometry(part.shape, part.params || {});
  if (part.subdivide) raw = subdivideAndSmooth(raw, part.subdivide);
  if (part.deform) raw = applyDeform(raw, part.deform);
  if (part.displace) raw = applyDisplace(raw, part.displace);

  const baseName = part.name || part.shape;
  const basePos = part.position || [0, 0, 0];
  const baseRot = part.rotation || [0, 0, 0];
  const baseScl = part.scale || [1, 1, 1];
  const material = makeMaterialObj(part);

  const instances = [];
  if (part.repeat && Number(part.repeat.count) > 1) {
    const rep = part.repeat;
    const count = Math.max(2, Math.min(64, Math.round(Number(rep.count))));
    if (Array.isArray(rep.offset)) {
      const [dx, dy, dz] = rep.offset.map(Number);
      for (let i = 0; i < count; i++) {
        instances.push({ name: `${baseName}_${i + 1}`, pos: [basePos[0] + dx * i, basePos[1] + dy * i, basePos[2] + dz * i], rot: baseRot });
      }
    } else {
      const axis = String(rep.axis || "y").toLowerCase();
      const radius = Number(rep.radius ?? 0);
      const a0 = Number(rep.angleStart ?? 0), a1 = Number(rep.angleEnd ?? 360);
      const closed = Math.abs(a1 - a0) >= 359.9;
      for (let i = 0; i < count; i++) {
        const deg = a0 + ((a1 - a0) * i) / (closed ? count : Math.max(1, count - 1));
        const rad = degToRad(deg);
        const pos = basePos.slice(), rot = baseRot.slice();
        if (axis === "y") { pos[0] += Math.sin(rad) * radius; pos[2] += Math.cos(rad) * radius; rot[1] += deg; }
        else if (axis === "z") { pos[0] += Math.cos(rad) * radius; pos[1] += Math.sin(rad) * radius; rot[2] += deg; }
        else { pos[1] += Math.cos(rad) * radius; pos[2] += Math.sin(rad) * radius; rot[0] += deg; }
        instances.push({ name: `${baseName}_${i + 1}`, pos, rot });
      }
    }
  } else {
    instances.push({ name: baseName, pos: basePos, rot: baseRot });
  }

  const out = [];
  for (const inst of instances) {
    out.push({ name: inst.name, shape: part.shape, ...transformRaw(raw, inst.pos, inst.rot, baseScl, material.textureScale, material.uvMode, null), material });
    if (part.mirror === "x" || part.mirror === "y" || part.mirror === "z") {
      out.push({ name: `${inst.name}_mirror_${part.mirror}`, shape: part.shape, ...transformRaw(raw, inst.pos, inst.rot, baseScl, material.textureScale, material.uvMode, part.mirror), material });
    }
  }
  return out;
}

function bakeProximityAO(parts, strength = 0.36) {
  const s = Math.max(0, Math.min(0.75, strength));
  if (s <= 1e-4) return;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const b = p.bounds;
    // Only test nearby overlapping/touching neighbors
    const nbrs = [];
    for (let j = 0; j < parts.length; j++) {
      if (i === j) continue;
      if (boxesOverlapOrTouch(b, parts[j].bounds, 0.09)) nbrs.push(parts[j].bounds);
    }
    if (nbrs.length === 0) continue;
    const pos = p.positions;
    const cols = p.colors && p.colors.length === pos.length ? p.colors : new Array(pos.length).fill(1);
    for (let v = 0; v < pos.length; v += 3) {
      const px = pos[v], py = pos[v + 1], pz = pos[v + 2];
      let occ = 0;
      for (const nb of nbrs) {
        const dx = Math.max(nb.min[0] - px, 0, px - nb.max[0]);
        const dy = Math.max(nb.min[1] - py, 0, py - nb.max[1]);
        const dz = Math.max(nb.min[2] - pz, 0, pz - nb.max[2]);
        const d = Math.hypot(dx, dy, dz);
        if (d < 0.065) occ = Math.max(occ, (1 - d / 0.065) * 0.72);
      }
      if (occ > 1e-3) {
        const k = 1 - occ * s;
        cols[v] *= k; cols[v + 1] *= k; cols[v + 2] *= k;
      }
    }
    p.colors = cols;
  }
}

function buildScene(sceneInput) {
  const partsInput = Array.isArray(sceneInput?.parts) ? sceneInput.parts : [];
  if (partsInput.length === 0) throw new Error("Scene must contain at least one part in `parts`.");
  const builtParts = [];
  for (const p of partsInput) builtParts.push(...expandPart(p));

  if (sceneInput.ground) {
    let minY = Infinity;
    for (const p of builtParts) minY = Math.min(minY, p.bounds.min[1]);
    if (isFinite(minY) && Math.abs(minY) > 1e-5) {
      for (const p of builtParts) {
        for (let i = 1; i < p.positions.length; i += 3) p.positions[i] -= minY;
        p.bounds = computeBounds(p.positions);
      }
    }
  }
  if (sceneInput.weathering || builtParts.some((p) => p.material?.wear)) {
    applyWeatheringToScene(builtParts, sceneInput.weathering || null);
  }
  if (sceneInput.contactAO !== false && builtParts.length > 1) {
    bakeProximityAO(builtParts, Number(sceneInput.aoStrength ?? 0.36));
  }
  return { name: sceneInput.name || "LucioModel", target: String(sceneInput.target || "game").toLowerCase(), parts: builtParts };
}

function applyWeatheringToScene(parts, globalWear) {
  const gEdge = Number(globalWear?.edgeWear ?? 0);
  const gGrime = Number(globalWear?.grime ?? 0);
  const gRust = Number(globalWear?.rust ?? 0);
  const gRustCol = parseHexColorSRGB(globalWear?.rustColor || "#7a3616");

  for (const p of parts) {
    const w = p.material?.wear;
    const edgeAmt = clamp01(Number(w?.edgeWear ?? gEdge));
    const grimeAmt = clamp01(Number(w?.grime ?? gGrime));
    const rustAmt = clamp01(Number(w?.rust ?? gRust));
    if (edgeAmt <= 1e-4 && grimeAmt <= 1e-4 && rustAmt <= 1e-4) continue;
    const rCol = w?.rustColor ? parseHexColorSRGB(w.rustColor) : gRustCol;

    const pos = p.positions, nrm = p.normals, idx = p.indices;
    const vCount = pos.length / 3;
    const avgN = new Float32Array(vCount * 3);
    const nCnt = new Float32Array(vCount);
    // Estimate neighbor normal divergence -> sharp convex edges
    const posSum = new Float32Array(vCount * 3);
    for (let t = 0; t < idx.length; t += 3) {
      const tri = [idx[t], idx[t + 1], idx[t + 2]];
      for (let i = 0; i < 3; i++) {
        const a = tri[i], b = tri[(i + 1) % 3];
        avgN[a * 3] += nrm[b * 3]; avgN[a * 3 + 1] += nrm[b * 3 + 1]; avgN[a * 3 + 2] += nrm[b * 3 + 2];
        posSum[a * 3] += pos[b * 3]; posSum[a * 3 + 1] += pos[b * 3 + 1]; posSum[a * 3 + 2] += pos[b * 3 + 2];
        nCnt[a]++;
      }
    }

    const cols = p.colors && p.colors.length === pos.length ? p.colors : new Array(pos.length).fill(1);
    const minY = p.bounds.min[1], spanY = Math.max(0.05, p.bounds.size[1]);
    for (let i = 0; i < vCount; i++) {
      const i3 = i * 3;
      const px = pos[i3], py = pos[i3 + 1], pz = pos[i3 + 2];
      const nx = nrm[i3], ny = nrm[i3 + 1], nz = nrm[i3 + 2];
      let edgeFactor = 0, concaveFactor = 0;
      if (nCnt[i] > 0) {
        const inv = 1 / nCnt[i];
        const anX = avgN[i3] * inv, anY = avgN[i3 + 1] * inv, anZ = avgN[i3 + 2] * inv;
        const anLen = Math.hypot(anX, anY, anZ) || 1;
        const dotN = (nx * anX + ny * anY + nz * anZ) / anLen;
        const sharp = clamp01((0.86 - dotN) * 3.2);
        const dx = px - posSum[i3] * inv, dy = py - posSum[i3 + 1] * inv, dz = pz - posSum[i3 + 2] * inv;
        const out = dx * nx + dy * ny + dz * nz;
        if (out >= 0) edgeFactor = sharp;
        else concaveFactor = clamp01(-out * 18);
      }
      const heightT = clamp01((py - minY) / spanY);
      const grime = grimeAmt * clamp01((1 - heightT) * 0.65 + (1 - (ny * 0.5 + 0.5)) * 0.35 + concaveFactor * 0.55);
      const rustNoise = clamp01((fbm3D(px * 4.5 + 1.3, py * 4.5, pz * 4.5 + 2.7, 3) - 0.38) * 2.4);
      const rust = rustAmt * rustNoise * (0.45 + 0.55 * (1 - heightT) + edgeFactor * 0.35);

      let cr = cols[i3], cg = cols[i3 + 1], cb = cols[i3 + 2];
      // Grime darkens crevices & undersides
      const gScale = 1 - grime * 0.42;
      cr *= gScale; cg *= gScale; cb *= gScale;
      // Rust blends warm oxide orange-brown
      cr = lerp(cr, rCol[0] * 1.15, rust * 0.72);
      cg = lerp(cg, rCol[1] * 0.92, rust * 0.72);
      cb = lerp(cb, rCol[2] * 0.75, rust * 0.72);
      // Edge wear brightens sharp convex bevels toward bare worn steel
      const ew = edgeAmt * edgeFactor * (0.55 + 0.45 * fbm3D(px * 7, py * 7, pz * 7, 2)) * 0.65;
      cr = lerp(cr, Math.min(1, cr * 1.18 + 0.08), ew);
      cg = lerp(cg, Math.min(1, cg * 1.18 + 0.08), ew);
      cb = lerp(cb, Math.min(1, cb * 1.20 + 0.09), ew);
      cols[i3] = clamp01(cr); cols[i3 + 1] = clamp01(cg); cols[i3 + 2] = clamp01(cb);
    }
    p.colors = cols;
  }
}

async function prepareSceneTextures(scene, texSize = 128) {
  const cache = new Map();
  for (const p of scene.parts) {
    const m = p.material;
    if (m.textureKind === "none") continue;
    if (cache.has(m.cacheKey)) {
      const c = cache.get(m.cacheKey);
      m.textureSize = c.textureSize;
      m.textureRGBA = c.textureRGBA;
      m.normalRGBA = c.normalRGBA;
      m.mrRGBA = c.mrRGBA;
      m.texturePNG = c.texturePNG;
      m.normalPNG = c.normalPNG;
      m.mrPNG = c.mrPNG;
      continue;
    }
    const { size, rgba, normalRGBA, mrRGBA } = generateProceduralPBRMaps(m.textureKind, m.colorSRGB, m.color2SRGB, texSize, m.roughness, m.metallic, m.decal);
    m.textureSize = size;
    m.textureRGBA = rgba;
    m.normalRGBA = normalRGBA;
    m.mrRGBA = mrRGBA;
    m.texturePNG = await encodePNG(size, size, rgba);
    m.normalPNG = await encodePNG(size, size, normalRGBA);
    m.mrPNG = await encodePNG(size, size, mrRGBA);
    cache.set(m.cacheKey, m);
  }
}

function boxesOverlapOrTouch(a, b, tol = 0.035) {
  return (
    a.min[0] <= b.max[0] + tol && a.max[0] >= b.min[0] - tol &&
    a.min[1] <= b.max[1] + tol && a.max[1] >= b.min[1] - tol &&
    a.min[2] <= b.max[2] + tol && a.max[2] >= b.min[2] - tol
  );
}

function inspectSceneReport(scene) {
  let gMin = [Infinity, Infinity, Infinity], gMax = [-Infinity, -Infinity, -Infinity];
  let totalVerts = 0, totalTris = 0;
  const partReports = scene.parts.map((p) => {
    totalVerts += p.positions.length / 3;
    totalTris += p.indices.length / 3;
    for (let i = 0; i < 3; i++) { gMin[i] = Math.min(gMin[i], p.bounds.min[i]); gMax[i] = Math.max(gMax[i], p.bounds.max[i]); }
    return {
      name: p.name, shape: p.shape,
      vertices: p.positions.length / 3,
      triangles: p.indices.length / 3,
      texture: p.material.textureKind,
      opacity: p.material.opacity,
      bounds: p.bounds,
    };
  });
  const n = scene.parts.length, visited = new Set([0]), queue = [0];
  while (queue.length > 0) {
    const curr = queue.shift();
    for (let j = 0; j < n; j++) {
      if (!visited.has(j) && boxesOverlapOrTouch(scene.parts[curr].bounds, scene.parts[j].bounds)) { visited.add(j); queue.push(j); }
    }
  }
  const detachedParts = [];
  for (let i = 0; i < n; i++) if (!visited.has(i)) detachedParts.push(scene.parts[i].name);

  const notes = [];
  if (scene.target === "roblox" && totalTris > 10000) {
    notes.push(`Roblox tip: ${totalTris} triangles exceeds 10,000 (single MeshPart soft limit is 10k-20k tris).`);
  }
  if (scene.target === "3d_print" && detachedParts.length > 0) {
    notes.push(`3D Print warning: ${detachedParts.length} detached part(s) will not print connected.`);
  }
  if (detachedParts.length > 0 && scene.target !== "3d_print") {
    notes.push(`Detached parts detected: ${detachedParts.join(", ")}`);
  }

  return {
    name: scene.name,
    target: scene.target,
    partCount: n,
    totalVertices: totalVerts,
    totalTriangles: totalTris,
    overallBounds: {
      min: gMin.map(round4), max: gMax.map(round4),
      size: [round4(gMax[0] - gMin[0]), round4(gMax[1] - gMin[1]), round4(gMax[2] - gMin[2])],
    },
    groundOffsetY: round4(gMin[1]),
    detachedParts,
    notes,
    parts: partReports,
  };
}

// ============================================================================
// Pure-JS PNG Encoder + CPU Software Rasterizer (With UV Texture Sampling!)
// ============================================================================

const BITMAP_FONT_3X5 = {
  A:["010","101","111","101","101"], B:["110","101","110","101","110"], C:["011","100","100","100","011"],
  D:["110","101","101","101","110"], E:["111","100","110","100","111"], F:["111","100","110","100","100"],
  G:["011","100","101","101","011"], H:["101","101","111","101","101"], I:["111","010","010","010","111"],
  J:["001","001","001","101","010"], K:["101","101","110","101","101"], L:["100","100","100","100","111"],
  M:["101","111","111","101","101"], N:["110","101","101","101","101"], O:["010","101","101","101","010"],
  P:["110","101","110","100","100"], Q:["010","101","101","111","011"], R:["110","101","110","101","101"],
  S:["011","100","010","001","110"], T:["111","010","010","010","010"], U:["101","101","101","101","111"],
  V:["101","101","101","101","010"], W:["101","101","111","111","101"], X:["101","101","010","101","101"],
  Y:["101","101","010","010","010"], Z:["111","001","010","100","111"],
  "0":["111","101","101","101","111"], "1":["010","110","010","010","111"], "2":["111","001","111","100","111"],
  "3":["111","001","111","001","111"], "4":["101","101","111","001","001"], "5":["111","100","111","001","111"],
  "6":["111","100","111","101","111"], "7":["111","001","010","010","010"], "8":["111","101","111","101","111"],
  "9":["111","101","111","001","111"], ".":["000","000","000","000","010"], ":":["000","010","000","010","000"],
  "-":["000","000","111","000","000"], "=":["000","111","000","111","000"], "%":["101","001","010","100","101"],
  " ":["000","000","000","000","000"],
};
function drawLabel(rgba, W, H, x0, y0, text, col = [160, 174, 198], scale = 2) {
  let cx = x0;
  for (const ch of text.toUpperCase()) {
    const g = BITMAP_FONT_3X5[ch];
    if (g) {
      for (let r = 0; r < 5; r++) for (let c = 0; c < 3; c++) if (g[r][c] === "1") {
        for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
          const px = cx + c * scale + sx, py = y0 + r * scale + sy;
          if (px >= 0 && px < W && py >= 0 && py < H) {
            const i = (py * W + px) * 4;
            rgba[i] = col[0]; rgba[i + 1] = col[1]; rgba[i + 2] = col[2]; rgba[i + 3] = 255;
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}
async function deflateZlib(raw) {
  if (typeof CompressionStream === "function") {
    const cs = new CompressionStream("deflate"), w = cs.writable.getWriter();
    w.write(raw); w.close();
    const chunks = [], r = cs.readable.getReader();
    let total = 0;
    while (true) { const { value, done } = await r.read(); if (done) break; chunks.push(value); total += value.length; }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  const maxBlock = 65535, blocks = Math.ceil(raw.length / maxBlock);
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  let p = 0, s1 = 1, s2 = 0;
  out[p++] = 0x78; out[p++] = 0x01;
  for (let i = 0; i < raw.length; i++) { s1 = (s1 + raw[i]) % 65521; s2 = (s2 + s1) % 65521; }
  for (let off = 0; off < raw.length; off += maxBlock) {
    const len = Math.min(maxBlock, raw.length - off);
    out[p++] = off + len >= raw.length ? 1 : 0;
    out[p++] = len & 0xff; out[p++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[p++] = nlen & 0xff; out[p++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(off, off + len), p); p += len;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  out[p++] = (adler >>> 24) & 0xff; out[p++] = (adler >>> 16) & 0xff; out[p++] = (adler >>> 8) & 0xff; out[p++] = adler & 0xff;
  return out;
}
async function encodePNG(width, height, rgba) {
  const rowBytes = width * 4, raw = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (rowBytes + 1);
    raw[dst] = 0;
    raw.set(rgba.subarray(y * rowBytes, y * rowBytes + rowBytes), dst + 1);
  }
  const idat = await deflateZlib(raw);
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false); dv.setUint32(4, height, false); ihdr[8] = 8; ihdr[9] = 6;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIHDR = pngChunk("IHDR", ihdr), cIDAT = pngChunk("IDAT", idat), cIEND = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + cIHDR.length + cIDAT.length + cIEND.length);
  let p = 0;
  out.set(sig, p); p += sig.length; out.set(cIHDR, p); p += cIHDR.length; out.set(cIDAT, p); p += cIDAT.length; out.set(cIEND, p);
  return out;
}

function makeCameraBasis(eye, target) {
  const f = v3.norm(v3.sub(target, eye));
  const r = v3.norm(v3.cross(f, Math.abs(f[1]) < 0.98 ? [0, 1, 0] : [0, 0, -1]));
  return { eye, f, r, u: v3.cross(r, f) };
}
function projectPoint(p, cam, vw, vh, fovScale, ox, oy) {
  const rel = v3.sub(p, cam.eye);
  const cz = v3.dot(rel, cam.f);
  if (cz <= 0.05) return null;
  const invZ = fovScale / cz;
  return [ox + vw * 0.5 + v3.dot(rel, cam.r) * invZ, oy + vh * 0.5 - v3.dot(rel, cam.u) * invZ, cz];
}
function drawLine2D(rgba, W, ox, oy, vw, vh, p0, p1, col) {
  let x0 = Math.round(p0[0]), y0 = Math.round(p0[1]);
  const x1 = Math.round(p1[0]), y1 = Math.round(p1[1]);
  const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1, dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
  let err = dx + dy, steps = 0;
  while (steps++ < Math.max(vw, vh) * 2) {
    if (x0 >= ox && x0 < ox + vw && y0 >= oy && y0 < oy + vh) {
      const i = (y0 * W + x0) * 4;
      rgba[i] = col[0]; rgba[i + 1] = col[1]; rgba[i + 2] = col[2]; rgba[i + 3] = 255;
    }
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

function sampleTextureLinear(mat, u, v) {
  if (!mat.textureRGBA) return mat.colorLinear;
  const s = mat.textureSize, buf = mat.textureRGBA;
  const fu = u * s - 0.5, fv = v * s - 0.5;
  const x0 = Math.floor(fu), y0 = Math.floor(fv);
  const fx = fu - x0, fy = fv - y0;
  const wx0 = ((x0 % s) + s) % s, wx1 = (wx0 + 1) % s;
  const wy0 = ((y0 % s) + s) % s, wy1 = (wy0 + 1) % s;
  const i00 = (wy0 * s + wx0) * 4, i10 = (wy0 * s + wx1) * 4;
  const i01 = (wy1 * s + wx0) * 4, i11 = (wy1 * s + wx1) * 4;
  const bilerp = (ch) => {
    const top = lerp(buf[i00 + ch], buf[i10 + ch], fx);
    const bot = lerp(buf[i01 + ch], buf[i11 + ch], fx);
    return srgbToLinear(lerp(top, bot, fy) / 255);
  };
  return [bilerp(0), bilerp(1), bilerp(2)];
}

function sampleNormalPerturb(mat, u, v, nx, ny, nz) {
  if (!mat.normalRGBA || mat.normalStrength <= 1e-3) return [nx, ny, nz];
  const s = mat.textureSize, buf = mat.normalRGBA;
  const wx = (((Math.floor(u * s) % s) + s) % s);
  const wy = (((Math.floor(v * s) % s) + s) % s);
  const i = (wy * s + wx) * 4;
  const tx = (buf[i] / 127.5 - 1) * mat.normalStrength * 0.18;
  const ty = (buf[i + 1] / 127.5 - 1) * mat.normalStrength * 0.18;
  const upRef = Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const tVec = v3.norm(v3.cross(upRef, [nx, ny, nz]));
  const bVec = v3.cross([nx, ny, nz], tVec);
  return v3.norm([
    nx + tVec[0] * tx + bVec[0] * ty,
    ny + tVec[1] * tx + bVec[1] * ty,
    nz + tVec[2] * tx + bVec[2] * ty,
  ]);
}

function buildShadowMap(scene, bounds, keyL, S = 160) {
  const zbuf = new Float32Array(S * S);
  zbuf.fill(Infinity);
  const upRef = Math.abs(keyL[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const right = v3.norm(v3.cross(upRef, keyL));
  const up = v3.cross(keyL, right);
  const c = bounds.center || [(bounds.min[0] + bounds.max[0]) * 0.5, (bounds.min[1] + bounds.max[1]) * 0.5, (bounds.min[2] + bounds.max[2]) * 0.5];
  const radius = Math.max(bounds.size[0], bounds.size[1], bounds.size[2], 0.5) * 0.62;
  const scale = (S * 0.46) / radius;
  const proj = (p) => {
    const dx = p[0] - c[0], dy = p[1] - c[1], dz = p[2] - c[2];
    const u = dx * right[0] + dy * right[1] + dz * right[2];
    const v = dx * up[0] + dy * up[1] + dz * up[2];
    const d = -(dx * keyL[0] + dy * keyL[1] + dz * keyL[2]);
    return [S * 0.5 + u * scale, S * 0.5 - v * scale, d];
  };
  for (const part of scene.parts) {
    if (part.material.opacity < 0.5) continue;
    const pos = part.positions, idx = part.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
      const s0 = proj([pos[i0], pos[i0 + 1], pos[i0 + 2]]);
      const s1 = proj([pos[i1], pos[i1 + 1], pos[i1 + 2]]);
      const s2 = proj([pos[i2], pos[i2 + 1], pos[i2 + 2]]);
      const area = (s1[0] - s0[0]) * (s2[1] - s0[1]) - (s1[1] - s0[1]) * (s2[0] - s0[0]);
      if (Math.abs(area) < 0.05) continue;
      const invA = 1 / area;
      const minX = Math.max(0, Math.floor(Math.min(s0[0], s1[0], s2[0])));
      const maxX = Math.min(S - 1, Math.ceil(Math.max(s0[0], s1[0], s2[0])));
      const minY = Math.max(0, Math.floor(Math.min(s0[1], s1[1], s2[1])));
      const maxY = Math.min(S - 1, Math.ceil(Math.max(s0[1], s1[1], s2[1])));
      for (let py = minY; py <= maxY; py++) {
        for (let px = minX; px <= maxX; px++) {
          const w0 = ((s1[0] - px) * (s2[1] - py) - (s1[1] - py) * (s2[0] - px)) * invA;
          const w1 = ((s2[0] - px) * (s0[1] - py) - (s2[1] - py) * (s0[0] - px)) * invA;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * s0[2] + w1 * s1[2] + w2 * s2[2];
          const si = py * S + px;
          if (z < zbuf[si]) zbuf[si] = z;
        }
      }
    }
  }
  return { zbuf, S, proj, bias: radius * 0.025 };
}

function sampleShadow(sm, wx, wy, wz) {
  const [sx, sy, d] = sm.proj([wx, wy, wz]);
  const ix = Math.round(sx), iy = Math.round(sy);
  if (ix < 1 || iy < 1 || ix >= sm.S - 1 || iy >= sm.S - 1) return 1.0;
  let lit = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      if (d - sm.bias <= sm.zbuf[(iy + oy) * sm.S + (ix + ox)]) lit++;
    }
  }
  return 0.42 + (lit / 9) * 0.58;
}

function shadePhong(base, Nx, Ny, Nz, vx, vy, vz, mat, keyL, fillL, shininess, shadowFactor = 1.0) {
  const nl = Math.hypot(Nx, Ny, Nz);
  let nx = nl > 1e-8 ? Nx / nl : 0, ny = nl > 1e-8 ? Ny / nl : 1, nz = nl > 1e-8 ? Nz / nl : 0;
  if (nx * vx + ny * vy + nz * vz < 0) { nx = -nx; ny = -ny; nz = -nz; }
  const NdotV = Math.max(0, nx * vx + ny * vy + nz * vz);
  const diffKey = Math.max(0, nx * keyL[0] + ny * keyL[1] + nz * keyL[2]) * shadowFactor;
  const diffFill = Math.max(0, nx * fillL[0] + ny * fillL[1] + nz * fillL[2]) * 0.36;
  const ambient = 0.14 + 0.08 * (ny * 0.5 + 0.5);
  const fresnel = Math.pow(1 - NdotV, 4.5);
  const rim = fresnel * (0.14 + 0.14 * mat.metallic);
  let hx = keyL[0] + vx, hy = keyL[1] + vy, hz = keyL[2] + vz;
  const hl = Math.hypot(hx, hy, hz) || 1;
  hx /= hl; hy /= hl; hz /= hl;
  const spec = Math.pow(Math.max(0, nx * hx + ny * hy + nz * hz), shininess) *
    (0.12 + 0.78 * (1 - mat.roughness)) * (0.35 + 0.65 * mat.metallic) * shadowFactor;
  // Subtle sky/horizon reflection tint ONLY on smooth bare metal (never washes out dark gunmetal)
  const gloss = Math.pow(1 - mat.roughness, 2);
  const ry = 2 * NdotV * ny - vy;
  const envSky = clamp01(ry * 0.5 + 0.5);
  const envK = mat.metallic * gloss * (0.12 + 0.88 * fresnel);
  const envR = lerp(0.05, 0.14, envSky) * envK;
  const envG = lerp(0.05, 0.16, envSky) * envK;
  const envB = lerp(0.06, 0.21, envSky) * envK;
  const diffScale = 1 - mat.metallic * 0.55;
  let r = base[0] * (ambient + (diffKey + diffFill) * diffScale) + spec * (mat.metallic ? base[0] * 0.78 + 0.22 : 1) + envR + rim * 0.16;
  let g = base[1] * (ambient + (diffKey + diffFill) * diffScale) + spec * (mat.metallic ? base[1] * 0.78 + 0.22 : 1) + envG + rim * 0.20;
  let bl = base[2] * (ambient + (diffKey + diffFill) * diffScale) + spec * (mat.metallic ? base[2] * 0.78 + 0.22 : 1) + envB + rim * 0.26;
  if (mat.emissiveLinear) {
    const k = mat.emissiveIntensity * 0.85;
    r += mat.emissiveLinear[0] * k; g += mat.emissiveLinear[1] * k; bl += mat.emissiveLinear[2] * k;
  }
  // ACES Filmic tone mapping for rich cinematic highlights & deep shadows
  const aces = (x) => clamp01((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
  const toByte = (c) => Math.max(0, Math.min(255, Math.round(linearToSrgb(aces(c * 1.12)) * 255)));
  return [toByte(r), toByte(g), toByte(bl)];
}

function rasterizeViewport(scene, bounds, cam, rgba, zbuf, W, H, ox, oy, vw, vh, label, opts = {}) {
  const maxDim = Math.max(bounds.size[0], bounds.size[1], bounds.size[2], 0.2);
  const fovScale = Math.min(vw, vh) * 1.18;
  const halfW = vw * 0.5, halfH = vh * 0.5;
  for (let y = oy; y < oy + vh; y++) {
    const dy = (y - oy - halfH) / Math.max(1, halfH);
    const t = (y - oy) / Math.max(1, vh - 1);
    for (let x = ox; x < ox + vw; x++) {
      const dx = (x - ox - halfW) / Math.max(1, halfW);
      const vig = clamp01(1 - (dx * dx + dy * dy) * 0.42);
      const glow = vig * 18;
      const idx = y * W + x; zbuf[idx] = Infinity;
      const pIdx = idx * 4;
      rgba[pIdx] = Math.round(18 + t * 12 + glow * 0.85);
      rgba[pIdx + 1] = Math.round(21 + t * 14 + glow * 0.95);
      rgba[pIdx + 2] = Math.round(28 + t * 18 + glow * 1.15);
      rgba[pIdx + 3] = 255;
    }
  }
  const bCol = [48, 56, 72];
  for (let x = ox; x < ox + vw; x++) {
    const i1 = (oy * W + x) * 4, i2 = ((oy + vh - 1) * W + x) * 4;
    rgba[i1] = bCol[0]; rgba[i1 + 1] = bCol[1]; rgba[i1 + 2] = bCol[2];
    rgba[i2] = bCol[0]; rgba[i2 + 1] = bCol[1]; rgba[i2 + 2] = bCol[2];
  }
  for (let y = oy; y < oy + vh; y++) {
    const i1 = (y * W + ox) * 4, i2 = (y * W + ox + vw - 1) * 4;
    rgba[i1] = bCol[0]; rgba[i1 + 1] = bCol[1]; rgba[i1 + 2] = bCol[2];
    rgba[i2] = bCol[0]; rgba[i2 + 1] = bCol[1]; rgba[i2 + 2] = bCol[2];
  }
  const gHalf = Math.ceil(maxDim * 0.85), gStep = Math.max(0.25, gHalf / 3);
  for (let g = -gHalf; g <= gHalf + 1e-4; g += gStep) {
    const col = Math.abs(g) < 1e-3 ? [68, 82, 108] : [34, 40, 52];
    const a1 = projectPoint([g, 0, -gHalf], cam, vw, vh, fovScale, ox, oy);
    const b1 = projectPoint([g, 0, gHalf], cam, vw, vh, fovScale, ox, oy);
    if (a1 && b1) drawLine2D(rgba, W, ox, oy, vw, vh, a1, b1, col);
    const a2 = projectPoint([-gHalf, 0, g], cam, vw, vh, fovScale, ox, oy);
    const b2 = projectPoint([gHalf, 0, g], cam, vw, vh, fovScale, ox, oy);
    if (a2 && b2) drawLine2D(rgba, W, ox, oy, vw, vh, a2, b2, col);
  }
  const keyL = v3.norm([0.55, 0.78, 0.62]), fillL = v3.norm([-0.62, 0.28, -0.48]);
  const sm = buildShadowMap(scene, bounds, keyL, 160);
  const ordered = [
    ...scene.parts.filter((p) => p.material.opacity >= 0.99),
    ...scene.parts.filter((p) => p.material.opacity < 0.99),
  ];
  for (const part of ordered) {
    const pos = part.positions, nrm = part.normals, uvs = part.uvs, idx = part.indices, mat = part.material;
    const alpha = mat.opacity, isOpaque = alpha >= 0.99;
    const shininess = Math.max(4, Math.pow(1 - mat.roughness, 2) * 120);
    for (let t = 0; t < idx.length; t += 3) {
      const a0 = idx[t], a1 = idx[t + 1], a2 = idx[t + 2];
      const i0 = a0 * 3, i1 = a1 * 3, i2 = a2 * 3;
      const p0 = [pos[i0], pos[i0 + 1], pos[i0 + 2]];
      const p1 = [pos[i1], pos[i1 + 1], pos[i1 + 2]];
      const p2 = [pos[i2], pos[i2 + 1], pos[i2 + 2]];
      const s0 = projectPoint(p0, cam, vw, vh, fovScale, ox, oy);
      const s1 = projectPoint(p1, cam, vw, vh, fovScale, ox, oy);
      const s2 = projectPoint(p2, cam, vw, vh, fovScale, ox, oy);
      if (!s0 || !s1 || !s2) continue;
      const area = (s1[0] - s0[0]) * (s2[1] - s0[1]) - (s1[1] - s0[1]) * (s2[0] - s0[0]);
      if (Math.abs(area) < 0.01) continue;
      const V = v3.norm(v3.sub(cam.eye, [(p0[0] + p1[0] + p2[0]) / 3, (p0[1] + p1[1] + p2[1]) / 3, (p0[2] + p1[2] + p2[2]) / 3]));
      const invArea = 1 / area;
      const minX = Math.max(ox, Math.floor(Math.min(s0[0], s1[0], s2[0])));
      const maxX = Math.min(ox + vw - 1, Math.ceil(Math.max(s0[0], s1[0], s2[0])));
      const minY = Math.max(oy, Math.floor(Math.min(s0[1], s1[1], s2[1])));
      const maxY = Math.min(oy + vh - 1, Math.ceil(Math.max(s0[1], s1[1], s2[1])));
      const u0 = uvs[a0 * 2], v0 = uvs[a0 * 2 + 1], u1 = uvs[a1 * 2], v1 = uvs[a1 * 2 + 1], u2 = uvs[a2 * 2], v2 = uvs[a2 * 2 + 1];
      const vcol = part.colors;

      for (let py = minY; py <= maxY; py++) {
        for (let px = minX; px <= maxX; px++) {
          const w0 = ((s1[0] - px) * (s2[1] - py) - (s1[1] - py) * (s2[0] - px)) * invArea;
          const w1 = ((s2[0] - px) * (s0[1] - py) - (s2[1] - py) * (s0[0] - px)) * invArea;
          const w2 = 1 - w0 - w1;
          if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
          const z = w0 * s0[2] + w1 * s1[2] + w2 * s2[2];
          const idxPx = py * W + px;
          if (z >= zbuf[idxPx]) continue;

          let base = sampleTextureLinear(mat, w0 * u0 + w1 * u1 + w2 * u2, w0 * v0 + w1 * v1 + w2 * v2);
          if (vcol) {
            base = [
              base[0] * (w0 * vcol[i0] + w1 * vcol[i1] + w2 * vcol[i2]),
              base[1] * (w0 * vcol[i0 + 1] + w1 * vcol[i1 + 1] + w2 * vcol[i2 + 1]),
              base[2] * (w0 * vcol[i0 + 2] + w1 * vcol[i1 + 2] + w2 * vcol[i2 + 2]),
            ];
          }
          const su = w0 * u0 + w1 * u1 + w2 * u2, sv = w0 * v0 + w1 * v1 + w2 * v2;
          let Nx = w0 * nrm[i0] + w1 * nrm[i1] + w2 * nrm[i2];
          let Ny = w0 * nrm[i0 + 1] + w1 * nrm[i1 + 1] + w2 * nrm[i2 + 1];
          let Nz = w0 * nrm[i0 + 2] + w1 * nrm[i1 + 2] + w2 * nrm[i2 + 2];
          const nLen = Math.hypot(Nx, Ny, Nz) || 1;
          [Nx, Ny, Nz] = sampleNormalPerturb(mat, su, sv, Nx / nLen, Ny / nLen, Nz / nLen);
          const wx = w0 * p0[0] + w1 * p1[0] + w2 * p2[0];
          const wy = w0 * p0[1] + w1 * p1[1] + w2 * p2[1];
          const wz = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
          const sf = sampleShadow(sm, wx, wy, wz);
          const [cr, cg, cb] = shadePhong(base, Nx, Ny, Nz, V[0], V[1], V[2], mat, keyL, fillL, shininess, sf);
          const pIdx = idxPx * 4;
          if (isOpaque) { zbuf[idxPx] = z; rgba[pIdx] = cr; rgba[pIdx + 1] = cg; rgba[pIdx + 2] = cb; rgba[pIdx + 3] = 255; }
          else {
            const invA = 1 - alpha;
            rgba[pIdx] = Math.round(cr * alpha + rgba[pIdx] * invA);
            rgba[pIdx + 1] = Math.round(cg * alpha + rgba[pIdx + 1] * invA);
            rgba[pIdx + 2] = Math.round(cb * alpha + rgba[pIdx + 2] * invA);
            rgba[pIdx + 3] = 255;
          }
        }
      }
    }
  }
  if (opts?.wireframe) {
    const wCol = [72, 224, 210];
    for (const part of ordered) {
      const pos = part.positions, idx = part.indices;
      for (let t = 0; t < idx.length; t += 3) {
        const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
        const s0 = projectPoint([pos[i0], pos[i0 + 1], pos[i0 + 2]], cam, vw, vh, fovScale, ox, oy);
        const s1 = projectPoint([pos[i1], pos[i1 + 1], pos[i1 + 2]], cam, vw, vh, fovScale, ox, oy);
        const s2 = projectPoint([pos[i2], pos[i2 + 1], pos[i2 + 2]], cam, vw, vh, fovScale, ox, oy);
        if (s0 && s1) drawLine2D(rgba, W, ox, oy, vw, vh, s0, s1, wCol);
        if (s1 && s2) drawLine2D(rgba, W, ox, oy, vw, vh, s1, s2, wCol);
        if (s2 && s0) drawLine2D(rgba, W, ox, oy, vw, vh, s2, s0, wCol);
      }
    }
  }
  if (opts?.rulers && ox === 0 && oy === 0) {
    const tris = scene.parts.reduce((a, p) => a + p.indices.length / 3, 0);
    const hud = `${bounds.size[0].toFixed(2)}X${bounds.size[1].toFixed(2)}X${bounds.size[2].toFixed(2)} ${tris}T ${scene.parts.length}P`;
    drawLabel(rgba, W, H, ox + 8, oy + vh - 18, hud, [130, 215, 255], 1);
  }
  if (label) drawLabel(rgba, W, H, ox + 8, oy + 8, label, [160, 174, 198], W >= 512 ? 2 : 1);
}

async function renderPreviewPNG(scene, size = 512, opts = {}) {
  const outW = Math.max(256, Math.min(768, Math.round(size / 2) * 2));
  const ss = opts.supersample === false ? 1 : 2;
  const W = outW * ss, H = outW * ss, vw = W / 2, vh = H / 2;
  const rgba = new Uint8Array(W * H * 4), zbuf = new Float32Array(W * H);

  let b = inspectSceneReport(scene).overallBounds;
  if (opts.focus) {
    const target = scene.parts.find((p) => p.name.toLowerCase().includes(String(opts.focus).toLowerCase()));
    if (target) b = target.bounds;
  }
  const center = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  const dist = Math.max(0.25, Math.hypot(b.size[0], b.size[1], b.size[2]) * 0.55) * 3.0;
  const views = [
    { ox: 0,  oy: 0,  label: "FRONT", eye: [center[0], center[1], center[2] + dist] },
    { ox: vw, oy: 0,  label: "RIGHT", eye: [center[0] + dist, center[1], center[2]] },
    { ox: 0,  oy: vh, label: "BACK",  eye: [center[0], center[1], center[2] - dist] },
    { ox: vw, oy: vh, label: "ISO",   eye: [center[0] + dist * 0.72, center[1] + dist * 0.5, center[2] + dist * 0.72] },
  ];
  for (const v of views) rasterizeViewport(scene, b, makeCameraBasis(v.eye, center), rgba, zbuf, W, H, v.ox, v.oy, vw, vh, v.label, opts);

  if (ss === 1) return encodePNG(outW, outW, rgba);
  // Crisp 2x2 box-filter downsample (eliminates jagged edges & surface grain!)
  const out = new Uint8Array(outW * outW * 4);
  for (let y = 0; y < outW; y++) {
    for (let x = 0; x < outW; x++) {
      const i0 = ((y * 2) * W + x * 2) * 4;
      const i1 = i0 + 4;
      const i2 = i0 + W * 4;
      const i3 = i2 + 4;
      const dst = (y * outW + x) * 4;
      out[dst] = (rgba[i0] + rgba[i1] + rgba[i2] + rgba[i3]) >> 2;
      out[dst + 1] = (rgba[i0 + 1] + rgba[i1 + 1] + rgba[i2 + 1] + rgba[i3 + 1]) >> 2;
      out[dst + 2] = (rgba[i0 + 2] + rgba[i1 + 2] + rgba[i2 + 2] + rgba[i3 + 2]) >> 2;
      out[dst + 3] = 255;
    }
  }
  return encodePNG(outW, outW, out);
}

// ============================================================================
// Exporters: Binary glTF 2.0 (.glb w/ Embedded PNG Textures), Binary STL, OBJ
// ============================================================================

function uint8ToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const padTo4 = (n) => (n + 3) & ~3;

function exportGLBBytes(scene, opts = {}) {
  const mergeByMat = Boolean(opts.mergeByMaterial);
  const chunks = [];
  let byteOffset = 0;
  const bufferViews = [], accessors = [], images = [], textures = [], materials = [], meshes = [], nodes = [];
  const samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];

  const appendBytes = (rawBytes, target) => {
    const padded = padTo4(rawBytes.byteLength), buf = new Uint8Array(padded);
    buf.set(rawBytes);
    const bvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: rawBytes.byteLength, ...(target ? { target } : {}) });
    chunks.push(buf); byteOffset += padded;
    return bvIdx;
  };
  const appendTyped = (ta, target) => appendBytes(new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength), target);

  // Deduplicate embedded PNGs & materials by cacheKey (5-8x smaller GLBs!)
  const matIndexMap = new Map();
  const getMatIdx = (m) => {
    const mk = m.cacheKey || m.name;
    if (matIndexMap.has(mk)) return matIndexMap.get(mk);
    let texIdx = null, normTexIdx = null, mrTexIdx = null;
    if (m.texturePNG) {
      const imgIdx = images.length;
      images.push({ bufferView: appendBytes(m.texturePNG, undefined), mimeType: "image/png", name: `${m.name}_albedo` });
      texIdx = textures.length;
      textures.push({ sampler: 0, source: imgIdx });
    }
    if (m.normalPNG) {
      const nImgIdx = images.length;
      images.push({ bufferView: appendBytes(m.normalPNG, undefined), mimeType: "image/png", name: `${m.name}_normal` });
      normTexIdx = textures.length;
      textures.push({ sampler: 0, source: nImgIdx });
    }
    if (m.mrPNG) {
      const mrImgIdx = images.length;
      images.push({ bufferView: appendBytes(m.mrPNG, undefined), mimeType: "image/png", name: `${m.name}_mr` });
      mrTexIdx = textures.length;
      textures.push({ sampler: 0, source: mrImgIdx });
    }
    const pbr = {
      baseColorFactor: texIdx !== null ? [1, 1, 1, m.opacity] : [m.colorLinear[0], m.colorLinear[1], m.colorLinear[2], m.opacity],
      metallicFactor: mrTexIdx !== null ? 1.0 : m.metallic,
      roughnessFactor: mrTexIdx !== null ? 1.0 : m.roughness,
      ...(texIdx !== null ? { baseColorTexture: { index: texIdx } } : {}),
      ...(mrTexIdx !== null ? { metallicRoughnessTexture: { index: mrTexIdx } } : {}),
    };
    const matDef = {
      name: m.name,
      pbrMetallicRoughness: pbr,
      ...(normTexIdx !== null ? { normalTexture: { index: normTexIdx, scale: m.normalStrength } } : {}),
      ...(m.doubleSided ? { doubleSided: true } : {}),
    };
    if (m.emissiveLinear) {
      const k = Math.min(1, m.emissiveIntensity);
      matDef.emissiveFactor = [m.emissiveLinear[0] * k, m.emissiveLinear[1] * k, m.emissiveLinear[2] * k];
    }
    if (m.opacity < 0.999) matDef.alphaMode = "BLEND";
    const idx = materials.length;
    materials.push(matDef);
    matIndexMap.set(mk, idx);
    return idx;
  };

  const partsToExport = mergeByMat ? (() => {
    const groups = new Map();
    for (const p of scene.parts) {
      const k = p.material.cacheKey || p.material.name;
      if (!groups.has(k)) groups.set(k, { name: `Merged_${groups.size}_${p.material.textureKind}`, material: p.material, positions: [], normals: [], uvs: [], colors: [], indices: [], hasCol: false });
      const g = groups.get(k);
      const baseV = g.positions.length / 3;
      for (let i = 0; i < p.positions.length; i++) g.positions.push(p.positions[i]);
      for (let i = 0; i < p.normals.length; i++) g.normals.push(p.normals[i]);
      for (let i = 0; i < p.uvs.length; i++) g.uvs.push(p.uvs[i]);
      if (p.colors && p.colors.length === p.positions.length) g.hasCol = true;
      const srcCol = p.colors && p.colors.length === p.positions.length ? p.colors : null;
      for (let i = 0; i < p.positions.length; i++) g.colors.push(srcCol ? srcCol[i] : 1);
      for (let i = 0; i < p.indices.length; i++) g.indices.push(p.indices[i] + baseV);
    }
    return [...groups.values()].map((g) => ({
      name: g.name, material: g.material, positions: g.positions, normals: g.normals,
      uvs: g.uvs, colors: g.hasCol ? g.colors : null, indices: g.indices,
      bounds: computeBounds(g.positions),
    }));
  })() : scene.parts;

  partsToExport.forEach((p) => {
    const posArr = new Float32Array(p.positions), nrmArr = new Float32Array(p.normals), uvArr = new Float32Array(p.uvs);
    const useU32 = p.positions.length / 3 > 65535;
    const idxArr = useU32 ? new Uint32Array(p.indices) : new Uint16Array(p.indices);

    const posBV = appendTyped(posArr, 34962), nrmBV = appendTyped(nrmArr, 34962), uvBV = appendTyped(uvArr, 34962), idxBV = appendTyped(idxArr, 34963);
    const posAcc = accessors.length;
    accessors.push({ bufferView: posBV, componentType: 5126, count: p.positions.length / 3, type: "VEC3", min: p.bounds.min, max: p.bounds.max });
    const nrmAcc = accessors.length;
    accessors.push({ bufferView: nrmBV, componentType: 5126, count: p.normals.length / 3, type: "VEC3" });
    const uvAcc = accessors.length;
    accessors.push({ bufferView: uvBV, componentType: 5126, count: p.uvs.length / 2, type: "VEC2" });
    const idxAcc = accessors.length;
    accessors.push({ bufferView: idxBV, componentType: useU32 ? 5125 : 5123, count: p.indices.length, type: "SCALAR" });

    const attrs = { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc };
    if (p.colors && p.colors.length === p.positions.length) {
      const colLinear = new Float32Array(p.colors.length);
      for (let ci = 0; ci < p.colors.length; ci++) colLinear[ci] = srgbToLinear(clamp01(p.colors[ci]));
      const colBV = appendTyped(colLinear, 34962);
      const colAcc = accessors.length;
      accessors.push({ bufferView: colBV, componentType: 5126, count: p.colors.length / 3, type: "VEC3" });
      attrs.COLOR_0 = colAcc;
    }
    const meshIdx = meshes.length;
    meshes.push({
      name: p.name,
      primitives: [{ attributes: attrs, indices: idxAcc, material: getMatIdx(p.material) }],
    });
    nodes.push({ name: p.name, mesh: meshIdx });
  });

  // Export glTF 2.0 keyframe animations (plays natively in Blender, Unity, Godot, Three.js, Roblox!)
  const animations = [];
  if (Array.isArray(opts.animations) && opts.animations.length > 0) {
    const nodeByName = (nm) => nodes.findIndex((n) => n.name === nm || n.name.startsWith(nm));
    for (const anim of opts.animations) {
      if (!anim || !Array.isArray(anim.tracks)) continue;
      const samplersOut = [], channelsOut = [];
      for (const tr of anim.tracks) {
        const nIdx = nodeByName(tr.part);
        if (nIdx < 0 || !Array.isArray(tr.keys) || tr.keys.length < 2) continue;
        const times = new Float32Array(tr.keys.map((k) => Number(k[0])));
        const tBV = appendTyped(times, undefined);
        const tAcc = accessors.length;
        accessors.push({ bufferView: tBV, componentType: 5126, count: times.length, type: "SCALAR", min: [times[0]], max: [times[times.length - 1]] });
        const pathName = tr.property === "rotation" ? "rotation" : tr.property === "scale" ? "scale" : "translation";
        let outArr, accType;
        if (pathName === "rotation") {
          outArr = new Float32Array(tr.keys.length * 4);
          tr.keys.forEach((k, ki) => {
            const q = eulerDegToQuat(k[1], k[2], k[3]);
            outArr[ki * 4] = q[0]; outArr[ki * 4 + 1] = q[1]; outArr[ki * 4 + 2] = q[2]; outArr[ki * 4 + 3] = q[3];
          });
          accType = "VEC4";
        } else {
          outArr = new Float32Array(tr.keys.length * 3);
          tr.keys.forEach((k, ki) => {
            outArr[ki * 3] = Number(k[1]); outArr[ki * 3 + 1] = Number(k[2]); outArr[ki * 3 + 2] = Number(k[3]);
          });
          accType = "VEC3";
        }
        const oBV = appendTyped(outArr, undefined);
        const oAcc = accessors.length;
        accessors.push({ bufferView: oBV, componentType: 5126, count: tr.keys.length, type: accType });
        const sIdx = samplersOut.length;
        samplersOut.push({ input: tAcc, output: oAcc, interpolation: "LINEAR" });
        channelsOut.push({ sampler: sIdx, target: { node: nIdx, path: pathName } });
      }
      if (channelsOut.length > 0) animations.push({ name: anim.name || "anim", samplers: samplersOut, channels: channelsOut });
    }
  }

  const gltf = {
    asset: { version: "2.0", generator: `@${SERVER_NAME} MCP v${SERVER_VERSION}` },
    scene: 0,
    scenes: [{ name: scene.name, nodes: nodes.map((_, i) => i) }],
    nodes, meshes, materials, accessors, bufferViews,
    ...(images.length ? { images, textures, samplers } : {}),
    ...(animations.length ? { animations } : {}),
    buffers: [{ byteLength: byteOffset }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPadded = padTo4(jsonRaw.byteLength), jsonChunk = new Uint8Array(jsonPadded);
  jsonChunk.fill(0x20); jsonChunk.set(jsonRaw);
  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + byteOffset;
  const out = new Uint8Array(totalLen), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonChunk.byteLength, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  const binOff = 20 + jsonChunk.byteLength;
  dv.setUint32(binOff, byteOffset, true); dv.setUint32(binOff + 4, 0x004e4942, true);
  let wp = binOff + 8;
  for (const c of chunks) { out.set(c, wp); wp += c.byteLength; }
  return out;
}

function exportBinarySTL(scene) {
  let totalTris = 0;
  for (const p of scene.parts) totalTris += p.indices.length / 3;
  const out = new Uint8Array(84 + totalTris * 50);
  const dv = new DataView(out.buffer);
  const header = new TextEncoder().encode(`@Lucio v${SERVER_VERSION} - ${scene.name}`.slice(0, 80));
  out.set(header, 0);
  dv.setUint32(80, totalTris, true);

  let off = 84;
  for (const p of scene.parts) {
    const pos = p.positions, idx = p.indices;
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
      const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
      const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
      const cx = pos[c], cy = pos[c + 1], cz = pos[c + 2];
      const n = v3.norm(v3.cross([bx - ax, by - ay, bz - az], [cx - ax, cy - ay, cz - az]));
      // Z-up swap for 3D printers: (x, -z, y)
      dv.setFloat32(off, n[0], true); dv.setFloat32(off + 4, -n[2], true); dv.setFloat32(off + 8, n[1], true); off += 12;
      dv.setFloat32(off, ax, true); dv.setFloat32(off + 4, -az, true); dv.setFloat32(off + 8, ay, true); off += 12;
      dv.setFloat32(off, bx, true); dv.setFloat32(off + 4, -bz, true); dv.setFloat32(off + 8, by, true); off += 12;
      dv.setFloat32(off, cx, true); dv.setFloat32(off + 4, -cz, true); dv.setFloat32(off + 8, cy, true); off += 12;
      dv.setUint16(off, 0, true); off += 2;
    }
  }
  return out;
}

function exportOBJ(scene) {
  const lines = [`# Generated by @${SERVER_NAME} MCP v${SERVER_VERSION}`, `# Model: ${scene.name}`, ""];
  let vOff = 1;
  for (const p of scene.parts) {
    lines.push(`o ${p.name}`);
    for (let i = 0; i < p.positions.length; i += 3) lines.push(`v ${round4(p.positions[i])} ${round4(p.positions[i + 1])} ${round4(p.positions[i + 2])}`);
    for (let i = 0; i < p.uvs.length; i += 2) lines.push(`vt ${round4(p.uvs[i])} ${round4(p.uvs[i + 1])}`);
    for (let i = 0; i < p.normals.length; i += 3) lines.push(`vn ${round4(p.normals[i])} ${round4(p.normals[i + 1])} ${round4(p.normals[i + 2])}`);
    for (let i = 0; i < p.indices.length; i += 3) {
      const a = p.indices[i] + vOff, b = p.indices[i + 1] + vOff, c = p.indices[i + 2] + vOff;
      lines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}`);
    }
    vOff += p.positions.length / 3; lines.push("");
  }
  return lines.join("\n");
}

// ============================================================================
// Curated Textured Presets (Showcase detail + embedded PBR textures)
// ============================================================================

const PRESETS = {
  sword: {
    name: "LucioMagmaBlade",
    ground: true,
    target: "roblox",
    parts: [
      {
        name: "pommel", shape: "sphere", params: { radius: 0.12, scaleY: 0.85 },
        position: [0, 0.09, 0],
        material: { color: "#d4a63a", texture: "metal", textureColor2: "#8a621c", metallic: 0.92, roughness: 0.24 },
      },
      {
        name: "grip", shape: "lathe",
        params: { segments: 24, points: [[0,0.14],[0.065,0.18],[0.056,0.34],[0.068,0.52],[0.056,0.68],[0.075,0.72],[0,0.72]] },
        material: { color: "#5c3422", texture: "leather", textureColor2: "#2e170e", textureScale: 2.5, metallic: 0.04, roughness: 0.84 },
      },
      {
        name: "crossguard", shape: "extrude",
        params: { depth: 0.14, bevel: 0.025, points: [[-0.46,0.11],[-0.28,-0.05],[0.28,-0.05],[0.46,0.11],[0.28,0.14],[0,0.06],[-0.28,0.14]] },
        position: [0, 0.76, 0],
        material: { color: "#d4a63a", texture: "metal", textureColor2: "#7a5314", metallic: 0.92, roughness: 0.22 },
      },
      {
        name: "blade", shape: "extrude",
        params: { depth: 0.05, bevel: 0.02, points: [[-0.14,0],[0.14,0],[0.115,1.38],[0,1.82],[-0.115,1.38]] },
        position: [0, 0.8, 0],
        material: { color: "#ff5a1f", texture: "lava", textureColor2: "#2b0d06", textureScale: 1.5, metallic: 0.35, roughness: 0.32, emissive: "#ff3300", emissiveIntensity: 0.7 },
      },
      {
        name: "guard_gem", shape: "prism",
        params: { sides: 6, radiusTop: 0.074, radiusBottom: 0.074, height: 0.21 },
        rotation: [90, 0, 0], position: [0, 0.78, 0],
        material: { color: "#ffcf40", texture: "energy", textureColor2: "#ff7a00", metallic: 0.15, roughness: 0.1, emissive: "#ff8800", emissiveIntensity: 0.9 },
      },
    ],
  },
  dragon_shield: {
    name: "LucioScaleShield",
    ground: true,
    target: "game",
    parts: [
      {
        name: "shield_body", shape: "extrude",
        params: { depth: 0.14, bevel: 0.03, points: [[0,-0.72],[0.45,-0.32],[0.54,0.36],[0.42,0.58],[0,0.68],[-0.42,0.58],[-0.54,0.36],[-0.45,-0.32]] },
        position: [0, 0.72, 0],
        material: { color: "#2d5e4e", texture: "scales", textureColor2: "#142b24", textureScale: 2.2, metallic: 0.45, roughness: 0.42 },
      },
      {
        name: "rim_gear", shape: "gear",
        params: { teeth: 10, outerRadius: 0.34, rootRadius: 0.25, depth: 0.08, bevel: 0.015 },
        position: [0, 0.76, 0.085],
        material: { color: "#c99a42", texture: "metal", textureColor2: "#6e4d18", metallic: 0.92, roughness: 0.24 },
      },
      {
        name: "rivet", shape: "sphere", params: { radius: 0.042 },
        position: [0, 0.76, 0.115],
        repeat: { count: 6, axis: "z", radius: 0.2 },
        material: { color: "#e3bc68", texture: "metal", metallic: 0.95, roughness: 0.2 },
      },
      {
        name: "core", shape: "sphere", params: { radius: 0.13, scaleZ: 0.55 },
        position: [0, 0.76, 0.11],
        material: { color: "#38bdf8", texture: "energy", textureColor2: "#0369a1", metallic: 0.1, roughness: 0.1, emissive: "#0ea5e9", emissiveIntensity: 0.9 },
      },
    ],
  },
  twisted_pillar: {
    name: "LucioTwistedPillar",
    ground: true,
    target: "3d_print",
    parts: [
      {
        name: "base", shape: "box", params: { width: 0.72, height: 0.18, depth: 0.72, bevel: 0.03 },
        position: [0, 0.09, 0],
        material: { color: "#9ea5ad", texture: "bricks", textureColor2: "#4d535c", textureScale: 2.0, metallic: 0.05, roughness: 0.85 },
      },
      {
        name: "shaft", shape: "prism", params: { sides: 6, radiusTop: 0.22, radiusBottom: 0.26, height: 1.66 },
        position: [0, 0.88, 0],
        subdivide: 1,
        deform: { twist: 90 },
        displace: { strength: 0.015, scale: 6, octaves: 3 },
        material: { color: "#c4c9cf", texture: "stone", textureColor2: "#6b727d", textureScale: 1.6, metallic: 0.0, roughness: 0.82 },
      },
      {
        name: "cap", shape: "box", params: { width: 0.68, height: 0.16, depth: 0.68, bevel: 0.03 },
        position: [0, 1.56, 0],
        material: { color: "#9ea5ad", texture: "stone", textureColor2: "#4f565f", textureScale: 1.8, metallic: 0.05, roughness: 0.84 },
      },
    ],
  },
  hand: {
    name: "LucioSculptedHand",
    ground: true,
    target: "3d_print",
    parts: [
      {
        name: "hand", shape: "sdf",
        params: {
          resolution: 36, smooth: 0.06,
          ops: [
            { type: "capsule", a: [0, 0.0, 0], b: [0, 0.48, 0], r1: 0.24, r2: 0.22 },
            { type: "roundBox", center: [0, 0.72, 0], size: [0.58, 0.56, 0.22], roundness: 0.09, smooth: 0.1 },
            { type: "ellipsoid", center: [-0.21, 0.62, 0.07], radii: [0.16, 0.2, 0.12], smooth: 0.09 },
            { type: "ellipsoid", center: [0.22, 0.64, 0.05], radii: [0.12, 0.19, 0.1], smooth: 0.08 },
            { type: "capsule", a: [-0.27, 0.62, 0.04], b: [-0.46, 0.86, 0.09], r1: 0.095, r2: 0.078, smooth: 0.08 },
            { type: "capsule", a: [-0.46, 0.86, 0.09], b: [-0.56, 1.07, 0.11], r1: 0.078, r2: 0.064, smooth: 0.05 },
            { type: "capsule", a: [-0.2, 0.96, 0], b: [-0.24, 1.32, 0], r1: 0.074, r2: 0.064, smooth: 0.055 },
            { type: "capsule", a: [-0.24, 1.32, 0], b: [-0.25, 1.56, 0.01], r1: 0.064, r2: 0.052, smooth: 0.04 },
            { type: "capsule", a: [-0.06, 0.99, 0], b: [-0.07, 1.4, 0], r1: 0.076, r2: 0.064, smooth: 0.055 },
            { type: "capsule", a: [-0.07, 1.4, 0], b: [-0.07, 1.66, 0.01], r1: 0.064, r2: 0.052, smooth: 0.04 },
            { type: "capsule", a: [0.09, 0.97, 0], b: [0.1, 1.34, 0], r1: 0.072, r2: 0.06, smooth: 0.055 },
            { type: "capsule", a: [0.1, 1.34, 0], b: [0.11, 1.57, 0.01], r1: 0.06, r2: 0.049, smooth: 0.04 },
            { type: "capsule", a: [0.22, 0.92, 0], b: [0.26, 1.19, 0], r1: 0.06, r2: 0.05, smooth: 0.05 },
            { type: "capsule", a: [0.26, 1.19, 0], b: [0.28, 1.38, 0.01], r1: 0.05, r2: 0.042, smooth: 0.035 },
          ],
        },
        material: { color: "#e8b49a", texture: "skin", textureColor2: "#c98b70", textureScale: 2.0, metallic: 0.0, roughness: 0.65 },
      },
    ],
  },
};

// ============================================================================
// MCP Tool Schemas & Dispatcher
// ============================================================================

const PART_SCHEMA = {
  type: "object",
  required: ["shape"],
  properties: {
    name: { type: "string" },
    shape: { type: "string", enum: ["box","cylinder","cone","prism","sphere","torus","lathe","extrude","sweep","gear","arch","sdf"] },
    params: { type: "object" },
    subdivide: { type: "number", minimum: 0, maximum: 2, description: "Smooth subdivision level (0-2)." },
    displace: {
      type: "object",
      description: "3D FBM noise vertex displacement for organic surface detail.",
      properties: { strength: { type: "number" }, scale: { type: "number" }, octaves: { type: "number" } },
    },
    deform: {
      type: "object",
      description: "Smooth axis deformers along Y.",
      properties: { twist: { type: "number" }, bend: { type: "number" }, taper: { type: "number" } },
    },
    position: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
    rotation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
    scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
    mirror: { type: "string", enum: ["x", "y", "z"] },
    repeat: {
      type: "object",
      properties: {
        count: { type: "number", minimum: 2, maximum: 64 },
        axis: { type: "string", enum: ["x", "y", "z"] },
        radius: { type: "number" },
        angleStart: { type: "number" },
        angleEnd: { type: "number" },
        offset: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
      },
    },
    material: {
      type: "object",
      properties: {
        name: { type: "string" },
        color: { type: "string", description: "Primary sRGB hex color." },
        texture: { type: "string", enum: Object.keys(TEXTURE_DOCS) },
        textureColor2: { type: "string", description: "Secondary hex blend color for procedural texture." },
        textureScale: { type: "number", description: "UV tiling scale (default 1.2)." }, uvMode: { type: "string", enum: ["box", "cylindrical", "spherical"], default: "box" }, normalStrength: { type: "number", minimum: 0, maximum: 1, default: 0.75 },
        metallic: { type: "number", minimum: 0, maximum: 1 },
        roughness: { type: "number", minimum: 0, maximum: 1 },
        emissive: { type: "string" },
        emissiveIntensity: { type: "number" },
        opacity: { type: "number", minimum: 0, maximum: 1 },
        doubleSided: { type: "boolean" },
      },
    },
  },
};


// ============================================================================
// @Lucio v7.0.0 — Session Store, Assemblies, LOD, Watertight STL & Animation
// ============================================================================

const SCENE_STORE = new Map();

function eulerDegToQuat(rxDeg, ryDeg, rzDeg) {
  const rx = (Number(rxDeg) || 0) * Math.PI / 360;
  const ry = (Number(ryDeg) || 0) * Math.PI / 360;
  const rz = (Number(rzDeg) || 0) * Math.PI / 360;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  // ZYX order matching buildTransformMatrix
  return [
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

function expandAssemblyPart(part) {
  const type = String(part.assemblyType || part.params?.type || "").toLowerCase();
  const basePos = part.position || [0, 0, 0];
  const baseRot = part.rotation || [0, 0, 0];
  const mat = part.material || { color: "#43484f", texture: "metal", metallic: 0.82, roughness: 0.38 };
  const prm = part.params || {};
  const out = [];
  const off = (dx, dy, dz) => [basePos[0] + dx, basePos[1] + dy, basePos[2] + dz];

  if (type === "rivet_row") {
    const count = Math.max(2, Math.min(32, Math.round(Number(prm.count ?? 5))));
    const spacing = Number(prm.spacing ?? 0.1);
    const radius = Number(prm.radius ?? 0.012);
    const height = Number(prm.height ?? 0.016);
    const axis = prm.axis || "x";
    for (let i = 0; i < count; i++) {
      const d = (i - (count - 1) / 2) * spacing;
      out.push({
        name: `${part.name}_${i}`, shape: "cylinder",
        params: { radius, height, segments: 10 },
        position: axis === "x" ? off(d, 0, 0) : axis === "y" ? off(0, d, 0) : off(0, 0, d),
        rotation: baseRot, mirror: part.mirror, material: mat,
      });
    }
  } else if (type === "tape_wrap") {
    const count = Math.max(1, Math.min(12, Math.round(Number(prm.count ?? 3))));
    const radius = Number(prm.radius ?? 0.05);
    const width = Number(prm.width ?? 0.042);
    const tilt = Number(prm.tilt ?? 4);
    for (let i = 0; i < count; i++) {
      const dx = (i - (count - 1) / 2) * width * 0.88;
      out.push({
        name: `${part.name}_${i}`, shape: "cylinder",
        params: { radiusTop: radius + (i % 2) * 0.003, radiusBottom: radius, height: width, segments: 16 },
        position: off(dx, 0, 0),
        rotation: [baseRot[0], baseRot[1], baseRot[2] + (i % 2 ? tilt : -tilt)],
        material: { texture: "duct_tape", color: "#2285b8", metallic: 0.04, roughness: 0.65, ...mat },
      });
    }
  } else if (type === "picatinny_rail") {
    const len = Number(prm.length ?? 0.45);
    const wid = Number(prm.width ?? 0.055);
    const slots = Math.max(3, Math.min(24, Math.round(Number(prm.slots ?? 8))));
    out.push({
      name: `${part.name}_base`, shape: "box",
      params: { width: len, height: 0.018, depth: wid, bevel: 0.003 },
      position: basePos, rotation: baseRot, material: mat,
    });
    const step = len / slots;
    for (let i = 0; i < slots; i++) {
      const dx = (i - (slots - 1) / 2) * step;
      out.push({
        name: `${part.name}_lug_${i}`, shape: "box",
        params: { width: step * 0.56, height: 0.016, depth: wid * 1.12, bevel: 0.002 },
        position: off(dx, 0.015, 0), rotation: baseRot, material: mat,
      });
    }
  } else if (type === "vented_barrel") {
    const len = Number(prm.length ?? 0.55);
    const rad = Number(prm.radius ?? 0.042);
    const vents = Math.max(2, Math.min(12, Math.round(Number(prm.vents ?? 4))));
    out.push({
      name: `${part.name}_tube`, shape: "cylinder",
      params: { radius: rad * 0.72, height: len, segments: 18 },
      position: basePos, rotation: [0, 0, 90], material: mat,
    });
    out.push({
      name: `${part.name}_shroud`, shape: "cylinder",
      params: { radius: rad, height: len * 0.86, segments: 18 },
      position: basePos, rotation: [0, 0, 90], material: mat,
    });
    for (let i = 0; i < vents; i++) {
      const dx = (i - (vents - 1) / 2) * (len * 0.7 / vents);
      out.push({
        name: `${part.name}_vent_${i}`, shape: "cylinder",
        params: { radius: rad + 0.004, height: len * 0.06, segments: 16 },
        position: off(dx, 0, 0), rotation: [0, 0, 90],
        material: { color: "#14161a", texture: "none", roughness: 0.9, metallic: 0.2 },
      });
    }
  } else if (type === "bevel_plate") {
    const w = Number(prm.width ?? 0.4), h = Number(prm.height ?? 0.2), d = Number(prm.depth ?? 0.04);
    out.push({
      name: `${part.name}_plate`, shape: "box",
      params: { width: w, height: h, depth: d, bevel: Math.min(w, h, d) * 0.2 },
      position: basePos, rotation: baseRot, material: mat,
    });
    if (prm.bolts !== false) {
      const bx = w * 0.38, by = h * 0.32;
      for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        out.push({
          name: `${part.name}_bolt_${sx}_${sy}`, shape: "cylinder",
          params: { radius: Math.min(w, h) * 0.05, height: d * 1.25, segments: 8 },
          position: off(sx * bx, sy * by, 0), rotation: [90, 0, 0],
          material: { color: "#68707a", texture: "metal", metallic: 0.9, roughness: 0.28 },
        });
      }
    }
  }
  return out.length ? out : [{ ...part, shape: "box" }];
}

function simplifyPartMesh(part, ratio = 0.5) {
  const r = Math.max(0.08, Math.min(1.0, Number(ratio)));
  if (r >= 0.98 || part.indices.length < 36) return part;
  const sz = part.bounds.size;
  const maxD = Math.max(sz[0], sz[1], sz[2], 1e-4);
  // Grid resolution scales down with sqrt(ratio)
  const cells = Math.max(4, Math.round(28 * Math.sqrt(r)));
  const cellSize = maxD / cells;
  const map = new Map();
  const newPos = [], newNrm = [], newUV = [], newCol = part.colors ? [] : null;
  const remap = new Int32Array(part.positions.length / 3);
  const acc = [];
  for (let i = 0; i < remap.length; i++) {
    const i3 = i * 3, i2 = i * 2;
    const gx = Math.floor((part.positions[i3] - part.bounds.min[0]) / cellSize);
    const gy = Math.floor((part.positions[i3 + 1] - part.bounds.min[1]) / cellSize);
    const gz = Math.floor((part.positions[i3 + 2] - part.bounds.min[2]) / cellSize);
    const key = `${gx},${gy},${gz}`;
    let id = map.get(key);
    if (id === undefined) {
      id = acc.length;
      map.set(key, id);
      acc.push({ x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, u: 0, v: 0, cr: 0, cg: 0, cb: 0, c: 0 });
    }
    const a = acc[id];
    a.x += part.positions[i3]; a.y += part.positions[i3 + 1]; a.z += part.positions[i3 + 2];
    a.nx += part.normals[i3]; a.ny += part.normals[i3 + 1]; a.nz += part.normals[i3 + 2];
    a.u += part.uvs[i2]; a.v += part.uvs[i2 + 1];
    if (newCol) { a.cr += part.colors[i3]; a.cg += part.colors[i3 + 1]; a.cb += part.colors[i3 + 2]; }
    a.c++;
    remap[i] = id;
  }
  for (const a of acc) {
    const inv = 1 / a.c;
    newPos.push(a.x * inv, a.y * inv, a.z * inv);
    const nl = Math.hypot(a.nx, a.ny, a.nz) || 1;
    newNrm.push(a.nx / nl, a.ny / nl, a.nz / nl);
    newUV.push(a.u * inv, a.v * inv);
    if (newCol) newCol.push(a.cr * inv, a.cg * inv, a.cb * inv);
  }
  const newIdx = [];
  for (let t = 0; t < part.indices.length; t += 3) {
    const i0 = remap[part.indices[t]], i1 = remap[part.indices[t + 1]], i2 = remap[part.indices[t + 2]];
    if (i0 === i1 || i1 === i2 || i0 === i2) continue;
    newIdx.push(i0, i1, i2);
  }
  if (newIdx.length < 3) return part;
  return { ...part, positions: newPos, normals: newNrm, uvs: newUV, colors: newCol, indices: newIdx, bounds: computeBounds(newPos) };
}

function buildWatertightRemesh(scene, resolution = 42) {
  // Converts all scene parts into a single unified watertight SDF shell (zero internal faces for 3D printing!)
  const ops = [];
  for (const p of scene.parts) {
    if (p.material.opacity < 0.5) continue;
    const b = p.bounds;
    const cx = (b.min[0] + b.max[0]) * 0.5, cy = (b.min[1] + b.max[1]) * 0.5, cz = (b.min[2] + b.max[2]) * 0.5;
    ops.push({
      type: "roundBox",
      center: [cx, cy, cz],
      size: [Math.max(0.01, b.size[0]), Math.max(0.01, b.size[1]), Math.max(0.01, b.size[2])],
      radius: Math.min(b.size[0], b.size[1], b.size[2]) * 0.14,
      blend: "smooth_union",
      smooth: 0.015,
    });
  }
  const raw = makeSDF({ resolution: Math.max(20, Math.min(64, Math.round(resolution))), smooth: 0.015, ops });
  const bounds = computeBounds(raw.positions);
  return {
    name: `${scene.name}_watertight`,
    target: "3d_print",
    parts: [{
      name: `${scene.name}_shell`,
      positions: raw.positions,
      normals: raw.normals,
      uvs: new Array((raw.positions.length / 3) * 2).fill(0),
      indices: raw.indices,
      bounds,
      material: { name: "shell", colorSRGB: [0.8, 0.8, 0.8], colorLinear: [0.6, 0.6, 0.6], metallic: 0, roughness: 0.7, opacity: 1, textureKind: "none" },
    }],
  };
}

function buildAnimationPreset(preset, duration = 1.0, parts = []) {
  const names = parts.map((p) => p.name);
  const find = (sub) => names.find((n) => n.toLowerCase().includes(sub));
  if (preset === "spin") {
    return { name: "spin", duration, loop: true, tracks: [{ part: names[0] || "root", property: "rotation", keys: [[0,0,0,0],[duration*0.5,0,180,0],[duration,0,360,0]] }] };
  }
  if (preset === "bob") {
    return { name: "bob", duration, loop: true, tracks: [{ part: names[0] || "root", property: "position", keys: [[0,0,0,0],[duration*0.5,0,0.18,0],[duration,0,0,0]] }] };
  }
  if (preset === "recoil") {
    const tracks = [];
    const bolt = find("charging") || find("bolt");
    const mag = find("mag");
    if (bolt) tracks.push({ part: bolt, property: "position", keys: [[0,0,0,0],[duration*0.14,-0.16,0,0],[duration*0.35,0,0,0],[duration,0,0,0]] });
    if (mag) tracks.push({ part: mag, property: "position", keys: [[0,0,0,0],[duration*0.12,-0.015,-0.01,0],[duration*0.4,0,0,0],[duration,0,0,0]] });
    tracks.push({ part: find("receiver") || names[0] || "root", property: "rotation", keys: [[0,0,0,0],[duration*0.12,0,0,6],[duration*0.32,0,0,-1.5],[duration*0.65,0,0,0],[duration,0,0,0]] });
    return { name: "recoil", duration, loop: true, tracks };
  }
  if (preset === "reload") {
    const magNames = names.filter((n) => n.startsWith("magazine_") || n.startsWith("mag_rib_") || n.startsWith("mag_tape_"));
    const bolt = find("charging") || find("bolt_carrier");
    const tracks = (magNames.length ? magNames : [find("magazine") || names[0] || "root"]).map((m) => (
      { part: m, property: "position", keys: [[0,0,0,0],[duration*0.2,0,-0.34,0],[duration*0.48,0,-0.52,0],[duration*0.72,0,0,0],[duration,0,0,0]] }
    ));
    if (bolt) tracks.push({ part: bolt, property: "position", keys: [[0,0,0,0],[duration*0.74,0,0,0],[duration*0.84,-0.18,0,0],[duration*0.94,0,0,0],[duration,0,0,0]] });
    return { name: "reload", duration, loop: false, tracks };
  }
  return { name: "swing", duration, loop: true, tracks: [{ part: names[0] || "root", property: "rotation", keys: [[0,0,0,-25],[duration*0.5,0,0,35],[duration,0,0,-25]] }] };
}

function sampleAnimTrack(track, t) {
  const keys = track.keys;
  if (!keys || keys.length === 0) return null;
  if (t <= keys[0][0]) return [keys[0][1], keys[0][2], keys[0][3]];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return [last[1], last[2], last[3]];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = (t - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return [lerp(a[1], b[1], f), lerp(a[2], b[2], f), lerp(a[3], b[3], f)];
    }
  }
  return [last[1], last[2], last[3]];
}

function cloneSceneAtAnimTime(scene, anim, t) {
  const offsets = new Map();
  if (anim && Array.isArray(anim.tracks)) {
    for (const tr of anim.tracks) {
      const val = sampleAnimTrack(tr, t);
      if (!val) continue;
      if (!offsets.has(tr.part)) offsets.set(tr.part, { pos: [0,0,0], rot: [0,0,0], scl: [1,1,1] });
      const o = offsets.get(tr.part);
      if (tr.property === "position") o.pos = val;
      else if (tr.property === "rotation") o.rot = val;
      else if (tr.property === "scale") o.scl = val;
    }
  }
  const clonedParts = scene.parts.map((p) => {
    // Match exact part name or prefix for grouped animations
    let o = offsets.get(p.name);
    if (!o) {
      for (const [k, v] of offsets.entries()) {
        if (p.name.startsWith(k)) { o = v; break; }
      }
    }
    if (!o) return p;
    const M = buildTransformMatrix(o.pos, o.rot, o.scl);
    const np = new Array(p.positions.length);
    const nn = new Array(p.normals.length);
    for (let i = 0; i < p.positions.length; i += 3) {
      const pt = M.pos([p.positions[i], p.positions[i + 1], p.positions[i + 2]]);
      np[i] = pt[0]; np[i + 1] = pt[1]; np[i + 2] = pt[2];
      const nv = M.norm([p.normals[i], p.normals[i + 1], p.normals[i + 2]]);
      nn[i] = nv[0]; nn[i + 1] = nv[1]; nn[i + 2] = nv[2];
    }
    return { ...p, positions: np, normals: nn, bounds: computeBounds(np) };
  });
  return { ...scene, parts: clonedParts };
}

async function renderAnimationFilmstripPNG(scene, anim, size = 512) {
  const half = Math.floor(size / 2);
  const W = half * 2, H = half * 2;
  const rgba = new Uint8Array(W * H * 4);
  const zbuf = new Float32Array(W * H);
  const bounds = computeBounds(scene.parts.flatMap((p) => [p.bounds.min[0], p.bounds.min[1], p.bounds.min[2], p.bounds.max[0], p.bounds.max[1], p.bounds.max[2]]));
  const c = [(bounds.min[0] + bounds.max[0]) * 0.5, (bounds.min[1] + bounds.max[1]) * 0.5, (bounds.min[2] + bounds.max[2]) * 0.5];
  const maxD = Math.max(bounds.size[0], bounds.size[1], bounds.size[2], 0.5);
  const dist = maxD * 1.48;
  const cam = makeCameraBasis([c[0] + dist * 0.42, c[1] + dist * 0.24, c[2] + dist * 0.92], c);
  const dur = Math.max(0.05, Number(anim?.duration ?? 1.0));
  const fracs = [0, 0.25, 0.55, 0.9];
  const tiles = [[0, 0], [half, 0], [0, half], [half, half]];
  for (let i = 0; i < 4; i++) {
    const t = dur * fracs[i];
    const posed = cloneSceneAtAnimTime(scene, anim, t);
    rasterizeViewport(posed, bounds, cam, rgba, zbuf, W, H, tiles[i][0], tiles[i][1], half, half, `T=${t.toFixed(2)}S (${Math.round(fracs[i] * 100)}%)`);
  }
  return await encodePNG(W, H, rgba);
}


const TOOLS = [
  { name: "list_shapes", description: "List all 12 procedural 3D shape generators and detail modifiers (subdivide, displace, deform, repeat, mirror).", inputSchema: { type: "object", properties: {} } },
  { name: "list_textures", description: "List all 12 embedded procedural PBR texture generators supported in .glb exports and CPU previews.", inputSchema: { type: "object", properties: {} } },
  {
    name: "get_sample_scene",
    description: "Return a curated textured preset showing best-practice @Lucio detail & PBR setups (sword, dragon_shield, twisted_pillar, hand).",
    inputSchema: { type: "object", properties: { preset: { type: "string", enum: Object.keys(PRESETS), default: "sword" } } },
  },
  {
    name: "inspect_scene",
    description: "Validate bounding boxes, counts, floating parts, and target-specific checks (roblox triangle limit, 3d_print connectivity).",
    inputSchema: {
      type: "object", required: ["parts"],
      properties: { name: { type: "string" }, target: { type: "string", enum: ["roblox","3d_print","game"], default: "game" }, ground: { type: "boolean", default: true }, parts: { type: "array", items: PART_SCHEMA } },
    },
  },
  {
    name: "preview_scene",
    description: "CPU-render a labeled 4-view PNG turnaround (FRONT, RIGHT, BACK, ISO) WITH embedded procedural textures, Phong shading, and y=0 grid.",
    inputSchema: {
      type: "object", required: ["parts"],
      properties: { name: { type: "string" }, target: { type: "string", enum: ["roblox","3d_print","game"], default: "game" }, ground: { type: "boolean", default: true }, size: { type: "number", default: 512 }, focus: { type: "string", description: "Optional part name to zoom into for close-up inspection." }, supersample: { type: "boolean", default: true, description: "2x2 supersampled anti-aliasing." }, parts: { type: "array", items: PART_SCHEMA } },
    },
  },
  {
    name: "export_model",
    description: "Export the finished 3D model as textured binary PBR glTF 2.0 (.glb with embedded PNG textures), binary STL (.stl for 3D printing, Z-up), or Wavefront OBJ (.obj with UVs).",
    inputSchema: {
      type: "object", required: ["parts"],
      properties: {
        name: { type: "string" },
        target: { type: "string", enum: ["roblox","3d_print","game"], default: "game" },
        format: { type: "string", enum: ["glb","stl","obj"], default: "glb" },
        textureSize: { type: "number", default: 128, description: "Embedded PNG texture resolution (64-256)." },
        ground: { type: "boolean", default: true },
        parts: { type: "array", items: PART_SCHEMA },
      },
    },
  },
  { name: "create_scene", description: "Create a persistent in-session scene by ID for incremental part editing (add_part, update_part, delete_part).", inputSchema: { type: "object", properties: { sceneId: { type: "string" }, name: { type: "string" }, target: { type: "string" }, parts: { type: "array", items: PART_SCHEMA }, animations: { type: "array" } } } },
  { name: "get_scene", description: "Fetch the current JSON of a stored sceneId.", inputSchema: { type: "object", required: ["sceneId"], properties: { sceneId: { type: "string" } } } },
  { name: "add_part", description: "Append a single part (or assembly/csg) to a stored sceneId without resending the whole scene.", inputSchema: { type: "object", required: ["sceneId", "part"], properties: { sceneId: { type: "string" }, part: PART_SCHEMA } } },
  { name: "update_part", description: "Patch position, rotation, params, or material of one named part in a stored sceneId.", inputSchema: { type: "object", required: ["sceneId", "partName", "patch"], properties: { sceneId: { type: "string" }, partName: { type: "string" }, patch: { type: "object" } } } },
  { name: "delete_part", description: "Remove a named part from a stored sceneId.", inputSchema: { type: "object", required: ["sceneId", "partName"], properties: { sceneId: { type: "string" }, partName: { type: "string" } } } },
  { name: "preview_animation", description: "Render a 4-frame filmstrip PNG (t=0%, 25%, 55%, 90%) showing glTF keyframe animation playback across the scene.", inputSchema: { type: "object", properties: { sceneId: { type: "string" }, parts: { type: "array", items: PART_SCHEMA }, animation: { type: "object" }, preset: { type: "string", enum: ["recoil", "reload", "spin", "bob", "swing"] }, duration: { type: "number", default: 1.0 }, size: { type: "number", default: 512 } } } },
];

const SHAPE_DOCS = {
  box:      "{ width, height, depth, bevel? }",
  cylinder: "{ radiusTop, radiusBottom, height, segments?, openEnded? }",
  cone:     "{ radius, height, segments? }",
  prism:    "{ sides, radiusTop, radiusBottom, height }",
  sphere:   "{ radius, widthSegments?, heightSegments?, scaleX?, scaleY?, scaleZ? }",
  torus:    "{ radius, tube, radialSegments?, tubularSegments? }",
  lathe:    "{ points: [[r, y], ...], segments? }",
  extrude:  "{ points: [[x, y], ...], depth, bevel? }",
  sweep:    "{ path: [[x, y, z], ...], radius, radiusEnd?, segments? }",
  gear:     "{ teeth, outerRadius, rootRadius, depth, bevel? }",
  arch:     "{ outerRadius, innerRadius, startAngle, endAngle, depth, bevel?, segments? }",
  sdf:      "{ resolution?: 16..56, smooth?: 0.08, ops: [{ type: 'capsule'|'sphere'|'ellipsoid'|'roundBox'|'torus', blend?: 'smooth_union'|'smooth_subtract'|'union'|'subtract', ... }] }",
  _modifiers: "subdivide (0..2), displace ({ strength, scale, octaves }), deform ({ twist, bend, taper }), repeat ({ count, axis, radius, offset }), mirror ('x'|'y'|'z')",
};

async function handleToolCall(name, args = {}) {
  if (name === "list_shapes") return { content: [{ type: "text", text: JSON.stringify(SHAPE_DOCS, null, 2) }] };
  if (name === "list_textures") return { content: [{ type: "text", text: JSON.stringify(TEXTURE_DOCS, null, 2) }] };
  if (name === "get_sample_scene") {
    const key = PRESETS[args.preset] ? args.preset : "sword";
    return { content: [{ type: "text", text: JSON.stringify(PRESETS[key], null, 2) }] };
  }
  if (name === "inspect_scene") {
    const scene = buildScene({ ground: true, ...args });
    return { content: [{ type: "text", text: JSON.stringify(inspectSceneReport(scene), null, 2) }] };
  }
  if (name === "preview_scene") {
    const srcArgs = args.sceneId && SCENE_STORE.has(args.sceneId) ? { ...SCENE_STORE.get(args.sceneId), ...args } : args;
    const scene = buildScene({ ground: true, ...srcArgs });
    if (args.lod && Number(args.lod) < 1) scene.parts = scene.parts.map((p) => simplifyPartMesh(p, Number(args.lod)));
    await prepareSceneTextures(scene, Number(args.textureSize ?? 256));
    const report = inspectSceneReport(scene);
    const pngBytes = await renderPreviewPNG(scene, Number(args.size ?? 512), { focus: args.focus, supersample: args.supersample !== false, wireframe: Boolean(args.wireframe), rulers: Boolean(args.rulers) });
    return {
      content: [
        { type: "image", data: uint8ToBase64(pngBytes), mimeType: "image/png" },
        { type: "text", text: JSON.stringify({ views: "FRONT | RIGHT / BACK | ISO", pngBytes: pngBytes.byteLength, report }, null, 2) },
      ],
    };
  }
  if (name === "export_model") {
    const srcArgs = args.sceneId && SCENE_STORE.has(args.sceneId) ? { ...SCENE_STORE.get(args.sceneId), ...args } : args;
    let scene = buildScene({ ground: true, ...srcArgs });
    if (args.lod && Number(args.lod) < 1) scene.parts = scene.parts.map((p) => simplifyPartMesh(p, Number(args.lod)));
    if (args.watertight && String(args.format || "").toLowerCase() === "stl") scene = buildWatertightRemesh(scene, Number(args.remeshResolution ?? 42));
    const report = inspectSceneReport(scene);
    const fmt = String(args.format || "glb").toLowerCase();
    const safeName = scene.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (fmt === "obj") {
      return { content: [{ type: "text", text: JSON.stringify({ format: "obj", report }, null, 2) }, { type: "text", text: exportOBJ(scene) }] };
    }
    if (fmt === "stl") {
      const stl = exportBinarySTL(scene);
      return { content: [{ type: "text", text: JSON.stringify({ format: "stl", filename: `${safeName}.stl`, byteLength: stl.byteLength, report, stl_base64: uint8ToBase64(stl) }, null, 2) }] };
    }
    const texSize = Math.max(64, Math.min(256, Math.round(Number(args.textureSize ?? 128))));
    await prepareSceneTextures(scene, texSize);
    const glbAnims = (Array.isArray(args.animations) && args.animations.length > 0) ? args.animations : (args.animationPreset ? [buildAnimationPreset(args.animationPreset, Number(args.duration ?? 1.0), scene.parts)] : (Array.isArray(srcArgs.animations) ? srcArgs.animations : []));
    const glb = exportGLBBytes(scene, { mergeByMaterial: Boolean(args.mergeByMaterial) && glbAnims.length === 0, animations: glbAnims });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({ format: "glb", filename: `${safeName}.glb`, textureSize: texSize, byteLength: glb.byteLength, report, glb_base64: uint8ToBase64(glb) }, null, 2),
      }],
    };
  }
  // --- Incremental Scene Session Tools (v7.0.0) ---
  if (name === "create_scene") {
    const id = args.sceneId || `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const stored = { name: args.name || "LucioScene", target: args.target || "game", ground: args.ground ?? false, weathering: args.weathering || null, parts: Array.isArray(args.parts) ? args.parts : [], animations: Array.isArray(args.animations) ? args.animations : [] };
    SCENE_STORE.set(id, stored);
    return { content: [{ type: "text", text: JSON.stringify({ sceneId: id, partCount: stored.parts.length, name: stored.name }, null, 2) }] };
  }
  if (name === "get_scene") {
    const stored = SCENE_STORE.get(args.sceneId);
    if (!stored) throw new Error(`Scene not found: ${args.sceneId}`);
    return { content: [{ type: "text", text: JSON.stringify({ sceneId: args.sceneId, ...stored }, null, 2) }] };
  }
  if (name === "add_part") {
    const stored = SCENE_STORE.get(args.sceneId);
    if (!stored) throw new Error(`Scene not found: ${args.sceneId}`);
    if (!args.part || !args.part.name) throw new Error("add_part requires `part` with a `name`.");
    stored.parts.push(args.part);
    return { content: [{ type: "text", text: JSON.stringify({ sceneId: args.sceneId, added: args.part.name, partCount: stored.parts.length }, null, 2) }] };
  }
  if (name === "update_part") {
    const stored = SCENE_STORE.get(args.sceneId);
    if (!stored) throw new Error(`Scene not found: ${args.sceneId}`);
    const idx = stored.parts.findIndex((p) => p.name === args.partName);
    if (idx < 0) throw new Error(`Part not found: ${args.partName}`);
    stored.parts[idx] = {
      ...stored.parts[idx],
      ...(args.patch || {}),
      params: { ...(stored.parts[idx].params || {}), ...((args.patch && args.patch.params) || {}) },
      material: { ...(stored.parts[idx].material || {}), ...((args.patch && args.patch.material) || {}) },
    };
    return { content: [{ type: "text", text: JSON.stringify({ sceneId: args.sceneId, updated: args.partName, part: stored.parts[idx] }, null, 2) }] };
  }
  if (name === "delete_part") {
    const stored = SCENE_STORE.get(args.sceneId);
    if (!stored) throw new Error(`Scene not found: ${args.sceneId}`);
    const before = stored.parts.length;
    stored.parts = stored.parts.filter((p) => p.name !== args.partName);
    return { content: [{ type: "text", text: JSON.stringify({ sceneId: args.sceneId, deleted: before - stored.parts.length, partCount: stored.parts.length }, null, 2) }] };
  }
  // --- Animation Filmstrip Preview Tool (v7.0.0) ---
  if (name === "preview_animation") {
    const srcArgs = args.sceneId && SCENE_STORE.has(args.sceneId) ? { ...SCENE_STORE.get(args.sceneId), ...args } : args;
    const scene = buildScene({ ground: false, ...srcArgs });
    await prepareSceneTextures(scene, Number(args.textureSize ?? 256));
    const anim = args.animation || (args.preset ? buildAnimationPreset(args.preset, Number(args.duration ?? 1.0), scene.parts) : (Array.isArray(srcArgs.animations) && srcArgs.animations[0]) || buildAnimationPreset("spin", 1.0, scene.parts));
    const pngBytes = await renderAnimationFilmstripPNG(scene, anim, Number(args.size ?? 512));
    return {
      content: [
        { type: "image", data: uint8ToBase64(pngBytes), mimeType: "image/png" },
        { type: "text", text: JSON.stringify({ animation: anim.name, duration: anim.duration, tracks: anim.tracks.length, pngBytes: pngBytes.byteLength }, null, 2) },
      ],
    };
  }
  throw new Error(`Unknown tool: ${name}`);
}

// ============================================================================
// Landing Page & Worker Entry Point
// ============================================================================

function landingHTML(origin) {
  const cards = Object.keys(PRESETS).map((k) => `
    <div class="card">
      <img src="${origin}/sample.png?preset=${k}" alt="${k}" />
      <div class="row">
        <a class="btn" href="${origin}/sample.glb?preset=${k}">.glb</a>
        <a class="btn sec" href="${origin}/sample.stl?preset=${k}">.stl</a>
      </div>
    </div>`).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>@Lucio v${SERVER_VERSION} — Textured 3D MCP</title>
<style>
  body { font-family: system-ui,-apple-system,sans-serif; background:#0f1115; color:#eef1f6; margin:0; padding:36px 20px; line-height:1.6; }
  .wrap { max-width:860px; margin:0 auto; }
  .badge { display:inline-block; font-size:12px; padding:3px 10px; border-radius:999px; background:#1e293b; color:#38bdf8; border:1px solid #334155; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:14px; margin:18px 0; }
  .card { background:#181b22; border:1px solid #2a303c; border-radius:10px; padding:10px; }
  .card img { width:100%; border-radius:6px; display:block; margin-bottom:8px; }
  .row { display:flex; gap:8px; }
  pre, code { background:#181b22; border:1px solid #2a303c; border-radius:8px; font-family:ui-monospace,monospace; font-size:13px; }
  pre { padding:14px; overflow:auto; }
  a.btn { flex:1; text-align:center; padding:6px 8px; border-radius:6px; background:#ff5a1f; color:#fff; text-decoration:none; font-size:13px; font-weight:600; }
  a.btn.sec { background:#334155; }
</style></head><body><div class="wrap">
  <span class="badge">Zero-Dependency Cloudflare Worker · v${SERVER_VERSION}</span>
  <h1>@Lucio 3D MCP Server</h1>
  <p>Embedded procedural PBR textures, subdivision, 3D noise displacement, twist/bend/taper deformers, organic SDF sculpting, CPU textured previews, and <code>.glb</code> / <code>.stl</code> / <code>.obj</code> exports for Roblox, games, and 3D printing.</p>
  <pre>${origin}/mcp</pre>
  <div class="grid">${cards}</div>
</div></body></html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(landingHTML(url.origin), { headers: { "Content-Type": "text/html; charset=utf-8", ...cors } });
    }
    if (request.method === "GET" && url.pathname === "/sample.png") {
      const key = PRESETS[url.searchParams.get("preset")] ? url.searchParams.get("preset") : "sword";
      const scene = buildScene(PRESETS[key]);
      await prepareSceneTextures(scene, Number(args.textureSize ?? 256));
      return new Response(await renderPreviewPNG(scene, 512), { headers: { "Content-Type": "image/png", ...cors } });
    }
    if (request.method === "GET" && url.pathname === "/sample.glb") {
      const key = PRESETS[url.searchParams.get("preset")] ? url.searchParams.get("preset") : "sword";
      const scene = buildScene(PRESETS[key]);
      await prepareSceneTextures(scene, Number(args.textureSize ?? 256));
      return new Response(exportGLBBytes(scene), {
        headers: { "Content-Type": "model/gltf-binary", "Content-Disposition": `attachment; filename="lucio-${key}.glb"`, ...cors },
      });
    }
    if (request.method === "GET" && url.pathname === "/sample.stl") {
      const key = PRESETS[url.searchParams.get("preset")] ? url.searchParams.get("preset") : "sword";
      const scene = buildScene(PRESETS[key]);
      return new Response(exportBinarySTL(scene), {
        headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="lucio-${key}.stl"`, ...cors },
      });
    }
    if (url.pathname !== "/mcp" || request.method !== "POST") {
      return new Response("POST JSON-RPC 2.0 requests to /mcp", { status: 404, headers: cors });
    }
    if (env?.LUCIO_TOKEN && (request.headers.get("Authorization") || "") !== `Bearer ${env.LUCIO_TOKEN}`) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }), { status: 401, headers: { "Content-Type": "application/json", ...cors } });
    }
    let msg;
    try { msg = await request.json(); } catch {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }), { status: 400, headers: { "Content-Type": "application/json", ...cors } });
    }
    const { id = null, method, params = {} } = msg || {};
    const ok = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json", ...cors } });
    const err = (code, message) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { headers: { "Content-Type": "application/json", ...cors } });
    try {
      if (method === "initialize") return ok({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {}, prompts: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }, instructions: LUCIO_INSTRUCTIONS });
      if (method === "notifications/initialized" || method === "notifications/cancelled") return new Response(null, { status: 202, headers: cors });
      if (method === "ping") return ok({});
      if (method === "tools/list") return ok({ tools: TOOLS });
      if (method === "tools/call") return ok(await handleToolCall(params?.name, params?.arguments || {}));
      if (method === "prompts/list") return ok({ prompts: [{ name: "image_to_3d", description: "Turn a reference image into a textured, refined @Lucio 3D model for Roblox, games, or 3D printing.", arguments: [{ name: "subject", required: false }] }] });
      if (method === "prompts/get" && params?.name === "image_to_3d") {
        const subject = params?.arguments?.subject || "the object in the attached image";
        return ok({ description: "Lucio v4 textured modeling workflow", messages: [{ role: "user", content: { type: "text", text: `${LUCIO_INSTRUCTIONS}\n\nNow build: ${subject}. Use textures, bevels, subdivide/deform/displace where appropriate, preview_scene to inspect all 4 views, then export_model.` } }] });
      }
      return err(-32601, `Method not found: ${method}`);
    } catch (e) {
      return err(-32000, e?.message || String(e));
    }
  },
};
