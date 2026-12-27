import type { ProjectIconColor } from "@specweave-studio/contracts";
import {
  projectMark,
  type ProjectMarkShape,
} from "@specweave-studio/shared/projectMark";

/** Visual identity tokens for a generated project badge. */
export interface ProjectIdentity {
  readonly monogram: string;
  readonly color: ProjectIconColor;
  /** The seeded motif drawn behind the monogram (1750). */
  readonly shapes: ReadonlyArray<ProjectMarkShape>;
}

/**
 * Derives the stable monogram, colour and motif used when a project has no
 * icon. The recipe lives in `@specweave-studio/shared/projectMark` so the
 * server writes the same mark into folders it creates.
 */
export function deriveProjectIdentity(projectName: string): ProjectIdentity {
  const mark = projectMark(projectName);
  return { monogram: mark.monogram, color: mark.color, shapes: mark.shapes };
}
