import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/require-settled-machine-lists", {
  filename: "fixture.tsx",
});

describe("studio/require-settled-machine-lists", () => {
  rule.invalid(
    "reports leaving because a project is missing",
    `
    export function G({ id }: { id: string }) {
      const navigate = useNavigate();
      const project = useProjects().find((entry) => entry.id === id);
      useEffect(() => {
        if (project) return;
        void navigate({ to: "/" });
      }, [navigate, project]);
    }
  `,
  );

  rule.invalid(
    "reports an empty list read as loading",
    `
    export function I() {
      const mine = useProjects().filter((entry) => entry.mine);
      const isLoading = !mine.length;
      return isLoading ? "Loading" : mine.length;
    }
  `,
  );

  rule.invalid(
    "reports a leave behind an unrelated ready flag",
    `
    export function M({ id }: { id: string }) {
      const navigate = useNavigate();
      const ready = useEditorReady();
      const project = useProjects().find((entry) => entry.id === id);
      useEffect(() => {
        if (!project && ready) void navigate({ to: "/" });
      }, [navigate, project, ready]);
    }
  `,
  );

  rule.valid(
    "allows asking whether the machines answered",
    `
    export function J({ id }: { id: string }) {
      const navigate = useNavigate();
      const answered = useAllEnvironmentShellsBootstrapped();
      const project = useProjects().find((entry) => entry.id === id);
      useEffect(() => {
        if (!project && answered) void navigate({ to: "/" });
      }, [answered, navigate, project]);
    }
  `,
  );

  rule.valid(
    "allows leaving because it was found",
    `
    export function K({ id }: { id: string }) {
      const navigate = useNavigate();
      const project = useProjects().find((entry) => entry.id === id);
      useEffect(() => {
        if (project) void navigate({ to: "/projects/$key", params: { key: project.key } });
      }, [navigate, project]);
      return <p>{project === undefined ? "Not here yet" : project.title}</p>;
    }
  `,
  );
});
