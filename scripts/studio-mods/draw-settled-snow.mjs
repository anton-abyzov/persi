// Draws the snow that settles on the coordinator's input in New Year mode: a strip of heaped,
// lit, grainy snow that repeats sideways without a seam, once for light pages and once for dark.
// Run after changing it: node scripts/studio-mods/draw-settled-snow.mjs [output-dir]
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const out = NodePath.resolve(process.argv[2] ?? NodePath.join(root, "apps/web/src/mods/scenes"));

/** Runs in the page: returns one strip as a WebP data URL. */
function draw({ theme, width, height, rim }) {
  // Everything is measured in device pixels of a double-density picture.
  const hash = (x, y, seed) => {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 974634777);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const smooth = (t) => t * t * (3 - 2 * t);
  const mix = (a, b, t) => a + (b - a) * t;
  const step = (from, to, v) => smooth(Math.min(1, Math.max(0, (v - from) / (to - from))));
  /** Value noise that repeats every `width`; `cell` must divide it. */
  const noise = (x, y, cell, seed, cellY = cell) => {
    const columns = Math.round(width / cell);
    const gx = Math.floor(x / cell);
    const gy = Math.floor(y / cellY);
    const at = (cx, cy) => hash(((cx % columns) + columns) % columns, cy, seed);
    const tx = smooth(x / cell - gx);
    const ty = smooth(y / cellY - gy);
    return mix(
      mix(at(gx, gy), at(gx + 1, gy), tx),
      mix(at(gx, gy + 1), at(gx + 1, gy + 1), tx),
      ty,
    );
  };

  /** Rounded heaps side by side, melted into each other where they meet; repeats every `width`. */
  const heaps = (x, count, seed, low, high) => {
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const center = ((i + 0.15 + 0.7 * hash(i, 0, seed)) / count) * width;
      const half = (width / count) * (0.65 + 0.75 * hash(i, 1, seed));
      const away = Math.abs(((x - center + width * 1.5) % width) - width / 2) / half;
      if (away < 1) sum += (mix(low, high, hash(i, 2, seed)) * (1 - away * away) ** 1.5) ** 3;
    }
    return Math.cbrt(sum);
  };
  // The outline: broad drifts with smaller heaps on them, and an edge that is never quite even.
  const crest = (x) =>
    rim - (6 + heaps(x, 9, 21, 3, 25) + heaps(x, 26, 22, 0, 8) + 1.6 * noise(x, 0, 16, 3));
  // Snow hangs over the rim in soft lobes of every width.
  const hang = (x) =>
    rim + 2 + heaps(x, 13, 23, 0, 14) + heaps(x, 37, 24, 0, 6) + 0.8 * noise(x, 0, 12, 7);

  const tops = Float64Array.from({ length: width }, (_, x) => crest(x));
  const bottoms = Float64Array.from({ length: width }, (_, x) => hang(x));
  /** How far the surface stands towards the viewer. */
  const relief = (x, y) => {
    const column = ((x % width) + width) % width;
    const top = tops[column];
    const bottom = bottoms[column];
    const t = (y - top) / (bottom - top);
    if (t <= 0 || t >= 1) return 0;
    // Round at the crest, fullest above the rim, rolled under towards the hanging edge.
    const body = Math.sin(Math.PI * t ** 0.8) ** 0.7;
    return (
      body * Math.min(13, (bottom - top) * 0.42) +
      (noise(column, y, 36, 8, 20) - 0.5) * 5 +
      (noise(column, y, 12, 9, 8) - 0.5) * 1.9 +
      (noise(column, y, 4, 10, 4) - 0.5) * 0.6
    );
  };

  const [shade, middle, bright] =
    theme === "light"
      ? [
          [150, 172, 204],
          [219, 229, 242],
          [255, 255, 255],
        ]
      : [
          [84, 106, 150],
          [176, 196, 228],
          [250, 252, 255],
        ];
  const [lx, ly, lz] = [-0.38, -0.6, 0.7];
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const top = tops[x];
      const bottom = bottoms[x];
      const index = (y * width + x) * 4;
      // Grains break the edge up instead of leaving it cut.
      const crumb = (hash(x, y, 11) - 0.5) * 0.9;
      const cover =
        step(-0.9, 0.9, y - top + crumb) * (1 - step(-0.8, 0.8, y - bottom + crumb * 0.6));
      // The hanging snow throws a soft shadow on the input below it.
      const below = y - bottom;
      const shadow = below > -2 ? (theme === "light" ? 0.2 : 0.42) * Math.exp(-(below + 2) / 4) : 0;
      if (cover <= 0.004) {
        pixels.set(theme === "light" ? [70, 98, 146] : [0, 6, 20], index);
        pixels[index + 3] = y > rim ? shadow * 255 : 0;
        continue;
      }
      const nx = relief(x - 1, y) - relief(x + 1, y);
      const ny = relief(x, y - 1) - relief(x, y + 1);
      const lit = Math.max(0, (nx * lx + ny * ly + 2.6 * lz) / Math.hypot(nx, ny, 2.6));
      const depth = Math.min(1, Math.max(0, (y - top) / (bottom - top)));
      // Light scatters inside snow: shadows stay blue and soft, the crest glows.
      let tone = 0.16 + lit * 0.9 - 0.24 * depth ** 1.6;
      tone += (hash(x, y, 12) - 0.5) * 0.07;
      if (hash(x, y, 13) > 0.993 && depth < 0.7) tone += 0.35;
      // On a white page the crest needs a cool edge to be seen at all.
      if (theme === "light") tone = mix(Math.min(tone, 0.42), tone, step(0, 3.2, y - top));
      tone = Math.min(1, Math.max(0, tone));
      const color =
        tone < 0.55
          ? shade.map((c, i) => mix(c, middle[i], tone / 0.55))
          : middle.map((c, i) => mix(c, bright[i], (tone - 0.55) / 0.45));
      pixels.set(color, index);
      pixels[index + 3] = cover * 255;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas.toDataURL("image/webp", 0.86);
}

const { chromium } = NodeModule.createRequire(NodePath.join(root, "apps/server/package.json"))(
  "playwright-core",
);
const browser = await chromium.launch({
  headless: true,
  ...(process.env.STUDIO_TEST_CHROMIUM ? { executablePath: process.env.STUDIO_TEST_CHROMIUM } : {}),
});
try {
  const page = await browser.newPage();
  for (const theme of ["light", "dark"]) {
    // 720 by 32 pixels on the page; the input's edge is 21 pixels from the top.
    const url = await page.evaluate(draw, { theme, width: 1440, height: 64, rim: 42 });
    const file = NodePath.join(out, `settled-snow-${theme}.webp`);
    NodeFS.writeFileSync(file, Buffer.from(url.split(",")[1], "base64"));
    console.log(file, NodeFS.statSync(file).size);
  }
} finally {
  await browser.close();
}
