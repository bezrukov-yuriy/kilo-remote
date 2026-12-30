/**
 * Renders the PNG icons from `public/icon.svg` — pure Node (`node:zlib` for the PNG encoding), no
 * image libraries. The SVG is read as is, so the PNGs cannot drift from it. The renderer understands
 * straight-sided filled shapes only: `<path>` with the commands M/L/H/V/Z, `<rect>` and `<polygon>`.
 *
 *   npm run icons
 *
 * Output:
 *   - `images/icon.png` (256×256) — the icon of the VS Code extension;
 *   - `public/icon-32.png` — the favicon for browsers without SVG favicon support;
 *   - `public/icon-192.png`, `public/icon-512.png` — the manifest icons (`purpose: any`);
 *   - `public/icon-maskable-192.png`, `public/icon-maskable-512.png` — the same, with the drawing
 *     inside the safe zone (a circle of 80 % of the canvas) over the full-canvas background: Android
 *     crops maskable icons to any shape;
 *   - `public/apple-touch-icon.png` (180×180) — the iOS home screen icon: full-bleed, iOS rounds the
 *     corners itself.
 *
 * Layers are painted in document order; the first one is the background (it stays full-canvas in the
 * maskable icons). Anti-aliasing: 8 scanlines per pixel row, the coverage along a scanline is exact.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEW = 512;

// ─── SVG → layers ────────────────────────────────────────────────────────────

/** `#rgb` or `#rrggbb` → [r, g, b]. */
function color(hex) {
  const value = hex.trim();
  const full = value.length === 4 ? `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}` : value;
  if (!/^#[0-9a-f]{6}$/i.test(full)) throw new Error(`icon.svg: unsupported color "${hex}"`);
  return [0, 2, 4].map((at) => Number.parseInt(full.slice(at + 1, at + 3), 16));
}

/** The `d` of a path as polygons (closed subpaths) in the units of the viewBox. */
function parsePath(d) {
  const tokens = d.match(/[MmLlHhVvZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const polygons = [];
  let command = '';
  let polygon = null;
  let x = 0;
  let y = 0;
  let start = [0, 0];
  const number = () => {
    const token = tokens.shift();
    if (token === undefined || /^[a-z]$/i.test(token)) throw new Error(`icon.svg: bad path data in "${d}"`);
    return Number(token);
  };
  while (tokens.length > 0) {
    const head = tokens[0];
    // a letter starts a new command; otherwise coordinate groups repeat the current one (an "M" in the middle means "L")
    if (/^[A-Za-z]$/.test(head)) {
      tokens.shift();
      command = head;
    }
    if (!command) throw new Error(`icon.svg: the path must start with a command: "${d}"`);
    const relative = command === command.toLowerCase();
    switch (command.toUpperCase()) {
      case 'M': {
        x = number() + (relative ? x : 0);
        y = number() + (relative ? y : 0);
        start = [x, y];
        polygon = [start];
        polygons.push(polygon);
        command = relative ? 'l' : 'L';
        break;
      }
      case 'L': {
        if (!polygon) throw new Error(`icon.svg: coordinates before "M": "${d}"`);
        x = number() + (relative ? x : 0);
        y = number() + (relative ? y : 0);
        polygon.push([x, y]);
        break;
      }
      case 'H': {
        if (!polygon) throw new Error(`icon.svg: coordinates before "M": "${d}"`);
        x = number() + (relative ? x : 0);
        polygon.push([x, y]);
        break;
      }
      case 'V': {
        if (!polygon) throw new Error(`icon.svg: coordinates before "M": "${d}"`);
        y = number() + (relative ? y : 0);
        polygon.push([x, y]);
        break;
      }
      case 'Z': {
        if (!polygon) throw new Error(`icon.svg: "Z" without a subpath: "${d}"`);
        polygon.push(start);
        [x, y] = start;
        polygon = null;
        break;
      }
      default:
        throw new Error(`icon.svg: the path command "${command}" is not supported — straight segments only`);
    }
  }
  return polygons;
}

/** The shapes of the SVG as layers in document order: `{ fill, polygons }`. */
function parseLayers(svg) {
  const viewBox = /viewBox="([^"]+)"/.exec(svg)?.[1].split(/[\s,]+/).map(Number);
  if (!viewBox || viewBox.length !== 4 || viewBox[2] !== viewBox[3]) throw new Error('icon.svg: a square viewBox is required');
  const [offsetX, offsetY, size] = viewBox;
  if (size !== VIEW) throw new Error(`icon.svg: the viewBox must be ${VIEW}×${VIEW}`);
  const shift = ([px, py]) => [px - offsetX, py - offsetY];
  const layers = [];
  for (const match of svg.matchAll(/<(path|rect|polygon)\b([^>]*)>/g)) {
    const tag = match[1];
    const attrs = match[2] ?? '';
    const attr = (name, fallback) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? fallback;
    const stroke = attr('stroke', '');
    if (stroke !== '' && stroke !== 'none') throw new Error(`icon.svg: <${tag}> with a stroke is not supported`);
    if (attr('fill', '') === 'none') continue;
    const fill = color(attr('fill', '#000000'));
    let polygons;
    if (tag === 'path') polygons = parsePath(attr('d', ''));
    else if (tag === 'rect') {
      if (Number(attr('rx', '0')) > 0 || Number(attr('ry', '0')) > 0) throw new Error('icon.svg: <rect> with rounded corners is not supported — use a path');
      const rx = Number(attr('x', '0'));
      const ry = Number(attr('y', '0'));
      const w = rx + Number(attr('width', '0'));
      const h = ry + Number(attr('height', '0'));
      polygons = [[[rx, ry], [w, ry], [w, h], [rx, h], [rx, ry]]];
    } else {
      const points = (attr('points', '').match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? []).map(Number);
      if (points.length < 6 || points.length % 2 !== 0) throw new Error('icon.svg: bad <polygon points>');
      polygons = [Array.from({ length: points.length / 2 }, (_, at) => [points[at * 2], points[at * 2 + 1]])];
    }
    if (!polygons.length) throw new Error(`icon.svg: an empty <${tag}>`);
    layers.push({ fill, polygons: polygons.map((polygon) => polygon.map(shift)) });
  }
  if (!layers.length) throw new Error('icon.svg: no <path>, <rect> or <polygon> found');
  return layers;
}

/** The polygons scaled by `scale` around the center of the viewBox. */
function scaled(polygons, scale) {
  const c = VIEW / 2;
  return polygons.map((polygon) => polygon.map(([x, y]) => [c + (x - c) * scale, c + (y - c) * scale]));
}

// ─── Rasterization ───────────────────────────────────────────────────────────

/**
 * How much of every pixel (`size × size`, summed over `samples` scanlines per pixel row) the
 * polygons cover. Even-odd rule: a point is inside when a ray from it crosses an odd number of
 * edges. The coverage along a scanline is measured exactly; the rows are supersampled.
 */
function coverage(polygons, size, samples) {
  const result = new Float64Array(size * size);
  const rows = size * samples;
  const pixel = VIEW / size;
  const boxes = polygons.map((polygon) => {
    const xs = polygon.map(([x]) => x);
    const ys = polygon.map(([, y]) => y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
  for (let row = 0; row < rows; row++) {
    const y = ((row + 0.5) * VIEW) / rows;
    const crossings = [];
    polygons.forEach((polygon, index) => {
      const box = boxes[index];
      if (y < box[1] || y > box[3]) return;
      for (let k = 0; k < polygon.length; k++) {
        const [ax, ay] = polygon[k];
        const [bx, by] = polygon[(k + 1) % polygon.length];
        // half-open test: a vertex shared by two edges is counted once
        if ((ay <= y && by > y) || (by <= y && ay > y)) crossings.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      }
    });
    crossings.sort((a, b) => a - b);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = crossings[k];
      const to = crossings[k + 1];
      const first = Math.max(0, Math.floor(from / pixel));
      const last = Math.min(size - 1, Math.ceil(to / pixel) - 1);
      for (let px = first; px <= last; px++) {
        const overlap = Math.min(to, (px + 1) * pixel) - Math.max(from, px * pixel);
        if (overlap > 0) result[Math.floor(row / samples) * size + px] += overlap / pixel;
      }
    }
  }
  return result;
}

/** RGBA pixels of an icon: the layers in document order; the background (the first layer) stays full-canvas, the drawing is scaled by `scale`. */
function render(layers, size, scale) {
  const samples = 8;
  const covers = layers.map((layer, index) => coverage(index === 0 || scale === 1 ? layer.polygons : scaled(layer.polygons, scale), size, samples));
  const rgba = Buffer.alloc(size * size * 4);
  for (let p = 0; p < size * size; p++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0; // premultiplied
    layers.forEach((layer, index) => {
      const c = covers[index][p] / samples;
      const [cr, cg, cb] = layer.fill;
      r = cr * c + r * (1 - c);
      g = cg * c + g * (1 - c);
      b = cb * c + b * (1 - c);
      a = c + a * (1 - c);
    });
    rgba[p * 4] = a === 0 ? 0 : Math.round(r / a);
    rgba[p * 4 + 1] = a === 0 ? 0 : Math.round(g / a);
    rgba[p * 4 + 2] = a === 0 ? 0 : Math.round(b / a);
    rgba[p * 4 + 3] = Math.round(a * 255);
  }
  return rgba;
}

// ─── PNG ─────────────────────────────────────────────────────────────────────

/** A PNG (8 bits per channel, RGBA, no interlace) from raw RGBA pixels; every scanline uses the "Up" filter — flat icons compress best this way. */
function png(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (stride + 1);
    raw[row] = 2;
    for (let i = 0; i < stride; i++) {
      const above = y === 0 ? 0 : rgba[(y - 1) * stride + i];
      raw[row + 1 + i] = (rgba[y * stride + i] - above) & 0xff;
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // bit depth 8, color type RGBA (6), deflate, no filter method, no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── Output ──────────────────────────────────────────────────────────────────

/** The files of `public/` and `images/` together with the manifest and index.html that reference them. */
const OUTPUTS = [
  { file: 'images/icon.png', size: 256, scale: 1 },
  { file: 'icon-32.png', size: 32, scale: 1 },
  { file: 'icon-192.png', size: 192, scale: 1 },
  { file: 'icon-512.png', size: 512, scale: 1 },
  // the drawing at 85 % stays inside the safe zone — a circle of radius 205 around the center
  { file: 'icon-maskable-192.png', size: 192, scale: 0.85 },
  { file: 'icon-maskable-512.png', size: 512, scale: 0.85 },
  { file: 'apple-touch-icon.png', size: 180, scale: 1 },
];

const layers = parseLayers(await readFile(path.join(root, 'public', 'icon.svg'), 'utf8'));
await mkdir(path.join(root, 'images'), { recursive: true });
for (const { file, size, scale } of OUTPUTS) {
  const image = png(size, render(layers, size, scale));
  await writeFile(path.join(root, file.startsWith('images/') ? file : path.join('public', file)), image);
  console.log(`${file}: ${size}x${size}, ${image.length} bytes`);
}
