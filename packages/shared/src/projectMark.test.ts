import { describe, expect, it } from "vite-plus/test";

import {
  isAppGeneratedProjectIcon,
  projectMark,
  projectMarkColor,
  projectMarkSvg,
} from "./projectMark.ts";

// The colour every project had before 1750, computed the old way. The mark
// must keep it, or every existing project changes colour on update.
const LEGACY_ORDER = [
  "gray", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
];
function legacyColor(name: string): string {
  const seed = name.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % 18;
  return LEGACY_ORDER[index] ?? "blue";
}

// What ManagedProjectFolders wrote into new folders before 1750.
function legacySquare(initials: string, background: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${initials}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

const NAMES = [
  "Nebula",
  "Silver Orchard",
  "Quiet Lantern Workshop",
  "m7forge",
  "1164 handoff move check",
  "文書",
  "",
  "---",
  "Persi",
  "specweave-umb",
];

describe("projectMark (1750)", () => {
  it("keeps every project's colour and letters", () => {
    for (const name of NAMES) {
      expect(projectMarkColor(name)).toBe(legacyColor(name));
      expect(projectMark(name).color).toBe(legacyColor(name));
    }
    expect(projectMark("Silver Orchard").monogram).toBe("SO");
    expect(projectMark("1164 handoff move check").monogram).toBe("HC");
    expect(projectMark("---").monogram).toBe("PR");
  });

  it("writes a standalone file the app recognises as its own", () => {
    const svg = projectMarkSvg("Silver Orchard & Co <x>");
    expect(svg).toContain('data-generator="persi-project-mark"');
    expect(svg).toContain(">SX</text>");
    expect(svg).not.toContain("<x>");
    expect(svg).not.toContain("currentColor");
    expect(isAppGeneratedProjectIcon(svg)).toBe(true);
    for (let index = 0; index < 300; index += 1) {
      expect(isAppGeneratedProjectIcon(projectMarkSvg(`Project ${index} & Co`))).toBe(true);
    }
    // Artwork replaced inside the tagged file, or the tag only mentioned: the user's.
    expect(isAppGeneratedProjectIcon(svg.replace(/<g[\s\S]*<\/g>/, '<circle r="4"/>'))).toBe(false);
    expect(
      isAppGeneratedProjectIcon(
        '<svg xmlns="http://www.w3.org/2000/svg"><!-- data-generator="persi-project-mark" --><circle r="4"/></svg>',
      ),
    ).toBe(false);
  });

  it("recognises the plain square written before 1750, and only that", () => {
    expect(isAppGeneratedProjectIcon(legacySquare("SO", "#2563eb"))).toBe(true);
    expect(isAppGeneratedProjectIcon(legacySquare("A", "#dc2626"))).toBe(true);
    expect(isAppGeneratedProjectIcon(legacySquare("SO", "#2563eb").replaceAll("\n", "\r\n"))).toBe(
      true,
    );
    // A user's own icon that started from the generated one is theirs.
    const edited = legacySquare("SO", "#2563eb").replace("</svg>", '<circle r="4"/></svg>');
    expect(isAppGeneratedProjectIcon(edited)).toBe(false);
    expect(
      isAppGeneratedProjectIcon('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>'),
    ).toBe(false);
  });
});
