import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  ProjectId,
} from "@specweave-studio/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  ProjectCheckoutTrustSettingsView,
  checkoutTrustChoice,
  checkoutTrustUpdates,
  checkoutTrustValue,
  type CheckoutTrustMember,
} from "./ProjectCheckoutTrustSettings";

const member = (
  environmentId: string,
  id: string,
  trustCheckoutSettings?: boolean,
  revision = 0,
): CheckoutTrustMember => ({
  environmentId: EnvironmentId.make(environmentId),
  id: ProjectId.make(id),
  workspaceSettings: {
    ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
    revision,
    ...(trustCheckoutSettings === undefined ? {} : { trustCheckoutSettings }),
  },
});

describe("checkout trust value", () => {
  it("is on when unset, off when saved off, and mixed when the copies disagree", () => {
    expect(checkoutTrustValue([member("m4", "a")])).toBe("on");
    expect(checkoutTrustValue([member("m4", "a", true), member("m1", "b")])).toBe("on");
    expect(checkoutTrustValue([member("m4", "a", false)])).toBe("off");
    expect(checkoutTrustValue([member("m4", "a", false), member("m1", "b")])).toBe("mixed");
  });
});

describe("checkout trust choice", () => {
  it("turns a mixed switch off everywhere, and otherwise takes the click", () => {
    expect(checkoutTrustChoice("mixed", true)).toBe(false);
    expect(checkoutTrustChoice("mixed", false)).toBe(false);
    expect(checkoutTrustChoice("off", true)).toBe(true);
    expect(checkoutTrustChoice("on", false)).toBe(false);
  });
});

describe("checkout trust updates", () => {
  it("writes the choice to every machine's copy at its own revision", () => {
    expect(
      checkoutTrustUpdates([member("m4", "a", undefined, 3), member("m1", "b", false, 7)], false),
    ).toEqual([
      {
        environmentId: "m4",
        input: {
          projectId: "a",
          workspaceSettings: { expectedRevision: 3, trustCheckoutSettings: false },
        },
      },
      {
        environmentId: "m1",
        input: {
          projectId: "b",
          workspaceSettings: { expectedRevision: 7, trustCheckoutSettings: false },
        },
      },
    ]);
  });
});

describe("ProjectCheckoutTrustSettingsView", () => {
  const render = (members: ReadonlyArray<CheckoutTrustMember>) =>
    renderToStaticMarkup(
      <ProjectCheckoutTrustSettingsView
        members={members}
        label={(environmentId) => environmentId.toUpperCase()}
        pending={false}
        error={null}
        onChange={() => {}}
      />,
    );

  it("names the agents it covers, what an untrusted checkout loses, and who it leaves alone", () => {
    const html = render([member("m4", "a")]);
    expect(html).toContain("Trust this checkout&#x27;s agent settings");
    expect(html).toContain("Cursor, Claude and Gemini");
    expect(html).toContain("rules files");
    expect(html).toContain("hooks");
    expect(html).toContain("project MCP servers");
    expect(html).toContain("your own MCP servers");
    expect(html).toContain("Codex uses its own trust settings");
    // OpenCode has no workspace trust: the text must not say it does.
    expect(html).not.toContain("OpenCode, use their own trust settings");
    expect(html).toContain("Titles, commit messages and other text written by any other agent");
    // Over ACP, Claude Agent and Cursor cannot be kept from the checkout's settings.
    expect(html).toContain("Claude Agent and Cursor from the ACP Registry do not start");
    expect(html).toContain("a cloned folder an agent adds as a project");
    expect(html).toContain('aria-checked="true"');
  });

  it("shows an untrusted checkout off, and nothing for a project with no copies", () => {
    expect(render([member("m4", "a", false)])).toContain('aria-checked="false"');
    expect(render([])).toBe("");
  });
});
