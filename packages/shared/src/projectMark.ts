/**
 * The generated mark a project shows when nobody picked an icon (1750).
 *
 * One deterministic recipe drawn two ways: live in the app (currentColor, so
 * it follows the theme) and as the `assets/icon.svg` file written into
 * folders the app creates. The monogram and hue are the ones the app has
 * always derived from the project name, so adding the mark changes no
 * project's colour; the tile, light and one motif picked from the same seed
 * are what is new.
 *
 * Everything here is a pure function of the name and cheap enough to run on
 * every render: no state, no randomness, no ids.
 */

/** The picker's colours, in the order the hue hash indexes them. */
export const PROJECT_MARK_COLORS = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
] as const;
export type ProjectMarkColor = (typeof PROJECT_MARK_COLORS)[number];

/** Solid shades for the standalone file, dark enough for white initials. */
const PROJECT_MARK_FILE_FILL: Record<ProjectMarkColor, string> = {
  gray: "#4b5563",
  red: "#dc2626",
  orange: "#ea580c",
  amber: "#d97706",
  yellow: "#ca8a04",
  lime: "#65a30d",
  green: "#16a34a",
  emerald: "#059669",
  teal: "#0d9488",
  cyan: "#0891b2",
  sky: "#0284c7",
  blue: "#2563eb",
  indigo: "#4f46e5",
  violet: "#7c3aed",
  purple: "#9333ea",
  fuchsia: "#c026d3",
  pink: "#db2777",
  rose: "#e11d48",
};

export const PROJECT_MARK_MOTIFS = ["orbit", "rings", "beams", "dune", "sun", "facets"] as const;
export type ProjectMarkMotif = (typeof PROJECT_MARK_MOTIFS)[number];

/**
 * One drawn element in a 16 x 16 box. `fill` paints the shape; otherwise it is
 * a stroke of `strokeWidth`. `opacity` is relative to the mark's colour.
 */
export type ProjectMarkShape =
  | {
      readonly kind: "circle";
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly fill: boolean;
      readonly opacity: number;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: "ellipse";
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly rotate: number;
      readonly opacity: number;
      readonly strokeWidth: number;
    }
  | {
      readonly kind: "path";
      readonly d: string;
      readonly fill: boolean;
      readonly opacity: number;
      readonly strokeWidth?: number;
    };

export interface ProjectMark {
  readonly monogram: string;
  readonly color: ProjectMarkColor;
  readonly motif: ProjectMarkMotif;
  readonly shapes: ReadonlyArray<ProjectMarkShape>;
}

function normalizeProjectName(projectName: string): string {
  return projectName.normalize("NFKC").trim();
}

/** Two letters from the name; a leading number names nothing ("1164 handoff check" is "HC"). */
export function projectMarkMonogram(projectName: string): string {
  const allWords = normalizeProjectName(projectName).match(/[\p{L}\p{N}]+/gu) ?? [];
  const words = allWords.slice(
    Math.max(
      0,
      allWords.findIndex((word) => /\p{L}/u.test(word)),
    ),
  );
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = Array.from(firstWord);
  const first = glyphs[0] ?? "P";
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? Array.from(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join("");
}

function seedText(projectName: string): string {
  return normalizeProjectName(projectName).toLocaleLowerCase("en-US") || "project";
}

/** The hue the app has always given this name. Changing it recolours every project. */
export function projectMarkColor(projectName: string): ProjectMarkColor {
  let index = 0;
  for (const glyph of seedText(projectName)) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % PROJECT_MARK_COLORS.length;
  }
  return PROJECT_MARK_COLORS[index] ?? "blue";
}

/** FNV-1a over the seed text: picks the motif and its orientation, independent of the hue. */
function seedHash(projectName: string): number {
  let hash = 0x811c9dc5;
  for (const glyph of seedText(projectName)) {
    hash ^= glyph.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const round = (value: number) => Math.round(value * 100) / 100;

// Corners in the order top-left, top-right, bottom-right, bottom-left.
const CORNERS = [
  [0, 0],
  [16, 0],
  [16, 16],
  [0, 16],
] as const;

function motifShapes(motif: ProjectMarkMotif, variant: number): ProjectMarkShape[] {
  const corner = CORNERS[variant % 4] ?? CORNERS[0];
  const [cx, cy] = corner;
  switch (motif) {
    case "orbit": {
      // A tilted ring with one body on it, kept inside the tile.
      const tilt = [-28, -16, 16, 28][variant % 4] ?? -28;
      const rx = 7.2;
      const ry = 2.6;
      const t = ((variant % 2 === 0 ? 25 : 205) * Math.PI) / 180;
      const px = rx * Math.cos(t);
      const py = ry * Math.sin(t);
      const a = (tilt * Math.PI) / 180;
      const bx = 8 + px * Math.cos(a) - py * Math.sin(a);
      const by = 8 + px * Math.sin(a) + py * Math.cos(a);
      return [
        { kind: "ellipse", cx: 8, cy: 8, rx, ry, rotate: tilt, opacity: 0.4, strokeWidth: 0.7 },
        { kind: "circle", cx: round(bx), cy: round(by), r: 1.15, fill: true, opacity: 0.95 },
      ];
    }
    case "rings":
      return [4.5, 7.5, 10.5].map((r, index) => ({
        kind: "circle" as const,
        cx,
        cy,
        r,
        fill: false,
        opacity: round(0.5 - index * 0.1),
        strokeWidth: 0.8,
      }));
    case "beams": {
      // Three parallel strokes across one corner.
      const sx = cx === 0 ? 1 : -1;
      const sy = cy === 0 ? 1 : -1;
      return [3, 5.5, 8].map((offset, index) => ({
        kind: "path" as const,
        d: `M${cx + sx * offset} ${cy}L${cx} ${cy + sy * offset}`,
        fill: false,
        opacity: round(0.55 - index * 0.12),
        strokeWidth: 0.85,
      }));
    }
    case "dune": {
      // A soft hill along the bottom (or top) edge with a contour line above it.
      const flip = variant % 2 === 1;
      const top = variant >= 2;
      const y = (value: number) => (top ? 16 - value : value);
      const x = (value: number) => (flip ? 16 - value : value);
      return [
        {
          kind: "path",
          d: `M${x(0)} ${y(12.6)}C${x(4.5)} ${y(10.4)} ${x(9)} ${y(14.6)} ${x(16)} ${y(11.4)}L${x(16)} ${y(16)}L${x(0)} ${y(16)}Z`,
          fill: true,
          opacity: 0.32,
        },
        {
          kind: "path",
          d: `M${x(0)} ${y(10.4)}C${x(4.5)} ${y(8.2)} ${x(9)} ${y(12.4)} ${x(16)} ${y(9.2)}`,
          fill: false,
          opacity: 0.45,
          strokeWidth: 0.7,
        },
      ];
    }
    case "sun":
      return [
        { kind: "circle", cx, cy, r: 5.4, fill: true, opacity: 0.32 },
        { kind: "circle", cx, cy, r: 7.6, fill: false, opacity: 0.42, strokeWidth: 0.7 },
      ];
    case "facets": {
      // Two folded planes in one corner, like light on a cut stone.
      const sx = cx === 0 ? 1 : -1;
      const sy = cy === 0 ? 1 : -1;
      const p = (dx: number, dy: number) => `${cx + sx * dx} ${cy + sy * dy}`;
      return [
        { kind: "path", d: `M${p(0, 0)}L${p(9, 0)}L${p(0, 9)}Z`, fill: true, opacity: 0.3 },
        { kind: "path", d: `M${p(9, 0)}L${p(0, 9)}L${p(5.5, 5.5)}Z`, fill: true, opacity: 0.18 },
      ];
    }
  }
}

const markCache = new Map<string, ProjectMark>();
const MARK_CACHE_LIMIT = 512;

/** The mark for a project name. Memoised: the sidebar asks on every render. */
export function projectMark(projectName: string): ProjectMark {
  const cached = markCache.get(projectName);
  if (cached) return cached;
  const hash = seedHash(projectName);
  const motif = PROJECT_MARK_MOTIFS[hash % PROJECT_MARK_MOTIFS.length] ?? "orbit";
  const variant = Math.floor(hash / PROJECT_MARK_MOTIFS.length) % 4;
  const mark: ProjectMark = {
    monogram: projectMarkMonogram(projectName),
    color: projectMarkColor(projectName),
    motif,
    shapes: motifShapes(motif, variant),
  };
  if (markCache.size >= MARK_CACHE_LIMIT) {
    const oldest = markCache.keys().next().value;
    if (oldest !== undefined) markCache.delete(oldest);
  }
  markCache.set(projectName, mark);
  return mark;
}

/** Marks the file the app writes, so discovery can tell it from an icon the user made. */
export const PROJECT_MARK_GENERATOR = "persi-project-mark";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function shapeSvg(shape: ProjectMarkShape, color: string): string {
  const paint = (fill: boolean, strokeWidth?: number) =>
    fill
      ? `fill="${color}" fill-opacity="${shape.opacity}"`
      : `fill="none" stroke="${color}" stroke-opacity="${shape.opacity}" stroke-width="${strokeWidth ?? 0.7}" stroke-linecap="round"`;
  switch (shape.kind) {
    case "circle":
      return `<circle cx="${shape.cx}" cy="${shape.cy}" r="${shape.r}" ${paint(shape.fill, shape.strokeWidth)}/>`;
    case "ellipse":
      return `<ellipse cx="${shape.cx}" cy="${shape.cy}" rx="${shape.rx}" ry="${shape.ry}" transform="rotate(${shape.rotate} ${shape.cx} ${shape.cy})" ${paint(false, shape.strokeWidth)}/>`;
    case "path":
      return `<path d="${shape.d}" ${paint(shape.fill, shape.strokeWidth)}/>`;
  }
}

/**
 * The standalone file for `assets/icon.svg`: a solid tile in the project's hue
 * with the motif and initials in white, readable on GitHub in light and dark.
 */
export function projectMarkSvg(projectName: string): string {
  const mark = projectMark(projectName);
  const fill = PROJECT_MARK_FILE_FILL[mark.color];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="64" height="64" data-generator="${PROJECT_MARK_GENERATOR}">`,
    `  <clipPath id="tile"><rect width="16" height="16" rx="4"/></clipPath>`,
    `  <g clip-path="url(#tile)">`,
    `    <rect width="16" height="16" fill="${fill}"/>`,
    `    <rect width="16" height="16" fill="#ffffff" fill-opacity="0.08"/>`,
    ...mark.shapes.map((shape) => `    ${shapeSvg(shape, "#ffffff")}`),
    `  </g>`,
    `  <text x="8" y="10.8" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${Array.from(mark.monogram).length > 1 ? 6.6 : 7.4}" font-weight="700" fill="#ffffff">${escapeXml(mark.monogram)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

// The plain square the app wrote into new folders before 1750, matched exactly
// so a file the user drew is never mistaken for it.
const LEGACY_GENERATED_ICON =
  /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64">\r?\n {2}<rect width="64" height="64" rx="14" fill="#[0-9a-f]{6}"\/>\r?\n {2}<text x="32" y="32" dy="0\.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="(?:26|32)" font-weight="600" fill="#ffffff">[^<]{0,40}<\/text>\r?\n<\/svg>$/;

// The mark this module writes, matched by its whole structure: the tag on the
// root element alone would also catch a file whose artwork the user replaced.
const NUM = "-?[0-9.]+";
const PAINT = `(?:fill="#ffffff" fill-opacity="${NUM}"|fill="none" stroke="#ffffff" stroke-opacity="${NUM}" stroke-width="${NUM}" stroke-linecap="round")`;
const SHAPE = `(?:<circle cx="${NUM}" cy="${NUM}" r="${NUM}" ${PAINT}/>|<ellipse cx="${NUM}" cy="${NUM}" rx="${NUM}" ry="${NUM}" transform="rotate\\(${NUM} ${NUM} ${NUM}\\)" ${PAINT}/>|<path d="[MLCZ0-9 .-]+" ${PAINT}/>)`;
const GENERATED_MARK = new RegExp(
  [
    `^<svg xmlns="http://www\\.w3\\.org/2000/svg" viewBox="0 0 16 16" width="64" height="64" data-generator="${PROJECT_MARK_GENERATOR}">`,
    ` {2}<clipPath id="tile"><rect width="16" height="16" rx="4"/></clipPath>`,
    ` {2}<g clip-path="url\\(#tile\\)">`,
    ` {4}<rect width="16" height="16" fill="#[0-9a-f]{6}"/>`,
    ` {4}<rect width="16" height="16" fill="#ffffff" fill-opacity="0\\.08"/>`,
    `(?: {4}${SHAPE}\\r?\\n){1,4} {2}</g>`,
    ` {2}<text x="8" y="10\\.8" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="(?:6\\.6|7\\.4)" font-weight="700" fill="#ffffff">[^<]{0,40}</text>`,
    `</svg>$`,
  ].join("\\r?\\n"),
);

/** True for an icon file the app itself generated (this mark, or the plain square before it). */
export function isAppGeneratedProjectIcon(svg: string): boolean {
  if (svg.length > 4096) return false;
  const text = svg.trim();
  return GENERATED_MARK.test(text) || LEGACY_GENERATED_ICON.test(text);
}
