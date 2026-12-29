import type { ProjectIconColor } from "@specweave-studio/contracts";
import type { ProjectMarkShape } from "@specweave-studio/shared/projectMark";
import { projectIconTileClassName } from "../projectIconColors";
import { cn } from "~/lib/utils";

const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Han, kana, Hangul and full-width forms run about one em wide, so two of
// them need a smaller size than two Latin capitals to stay inside the tile.
const WIDE_GLYPH =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uFF00-\uFFE6]/u;
// The widest capitals: a pair of them overruns the tile in a wide interface font.
const WIDE_LETTER = /[MWmw\u0428\u0429\u0416\u042E\u0424\u041C]/iu;
const TILE_SHADE = "linear-gradient(135deg, rgb(255 255 255 / 0.14), rgb(0 0 0 / 0.24))";

function monogramMetrics(text: string) {
  const glyphs = Array.from(monogramSegmenter.segment(text), (part) => part.segment);
  if (glyphs.length <= 1) return { fontSize: 9.2, y: 11.3, letterSpacing: undefined };
  if (glyphs.some((glyph) => WIDE_GLYPH.test(glyph))) {
    return { fontSize: 6.4, y: 10.3, letterSpacing: undefined };
  }
  if (glyphs.some((glyph) => WIDE_LETTER.test(glyph))) {
    return { fontSize: 6.8, y: 10.5, letterSpacing: -0.3 };
  }
  return { fontSize: 7.6, y: 10.75, letterSpacing: -0.25 };
}

// One element of the seeded motif, in the letters' colour at its own opacity.
// Plain shapes only: no <defs>, ids or filters, so a hundred marks on one page
// share nothing that could collide and nothing is rasterised twice.
function MarkShape({ shape }: { readonly shape: ProjectMarkShape }) {
  const paint = (fill: boolean, strokeWidth?: number) =>
    fill
      ? { fill: "currentColor", fillOpacity: shape.opacity }
      : {
          fill: "none",
          stroke: "currentColor",
          strokeOpacity: shape.opacity,
          strokeWidth: strokeWidth ?? 0.7,
          strokeLinecap: "round" as const,
        };
  switch (shape.kind) {
    case "circle":
      return (
        <circle cx={shape.cx} cy={shape.cy} r={shape.r} {...paint(shape.fill, shape.strokeWidth)} />
      );
    case "ellipse":
      return (
        <ellipse
          cx={shape.cx}
          cy={shape.cy}
          rx={shape.rx}
          ry={shape.ry}
          transform={`rotate(${shape.rotate} ${shape.cx} ${shape.cy})`}
          {...paint(false, shape.strokeWidth)}
        />
      );
    case "path":
      return <path d={shape.d} {...paint(shape.fill, shape.strokeWidth)} />;
  }
}

/**
 * A project's lettered tile. With `shapes` it is the generated mark a project
 * gets by default (1750); without, the plain monogram a user picked.
 */
export function ProjectMonogram({
  text,
  color,
  shapes,
  className,
}: {
  readonly text: string;
  readonly color: ProjectIconColor;
  readonly shapes?: ReadonlyArray<ProjectMarkShape> | undefined;
  readonly className?: string | undefined;
}) {
  const metrics = monogramMetrics(text);
  // Wrapped like the emoji and Lucide branches so the monogram sits where an
  // <img> favicon would. Menu items, buttons and the like pull every bare svg
  // in with [&_svg]:-mx-0.5 to trim the padding stroke icons carry, and this
  // tile has no such padding.
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox="0 0 16 16"
        data-project-mark={shapes ? "generated" : "monogram"}
        className={cn(
          "size-full overflow-hidden rounded-[25%] font-sans select-none",
          projectIconTileClassName(color),
        )}
        style={{ backgroundImage: TILE_SHADE }}
      >
        {shapes?.map((shape, index) => (
          <MarkShape key={index} shape={shape} />
        ))}
        <text
          x="8"
          y={metrics.y}
          textAnchor="middle"
          fill="currentColor"
          fontSize={metrics.fontSize}
          fontWeight="600"
          letterSpacing={metrics.letterSpacing}
          textRendering="geometricPrecision"
        >
          {text}
        </text>
      </svg>
    </span>
  );
}
