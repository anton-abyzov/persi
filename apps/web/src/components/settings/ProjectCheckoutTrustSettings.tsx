import { useLocale, useTx } from "../../i18n";
import { squashAtomCommandFailure } from "@specweave-studio/client-runtime/state/runtime";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { type EnvironmentId, projectTrustsCheckoutSettings } from "@specweave-studio/contracts";
import { useState } from "react";

import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLinkMachines } from "../studio/useLinkMachines";
import { Switch } from "../ui/switch";
import { mixedSwitchWords } from "./mixedSwitch.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export type CheckoutTrustMember = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "workspaceSettings"
>;

/** The project's trust across its machines; "mixed" when the copies disagree. */
export function checkoutTrustValue(
  members: ReadonlyArray<CheckoutTrustMember>,
): "on" | "off" | "mixed" {
  const values = new Set(
    members.map((member) => projectTrustsCheckoutSettings(member.workspaceSettings)),
  );
  if (values.size > 1) return "mixed";
  return values.has(false) ? "off" : "on";
}

/**
 * What a click saves. A mixed switch turns trust off everywhere, unlike other
 * mixed switches: a person turns it on again for every copy with one more click.
 */
export function checkoutTrustChoice(value: "on" | "off" | "mixed", checked: boolean): boolean {
  return value === "mixed" ? false : checked;
}

/** One settings patch per machine's copy, each at that copy's own revision. */
export function checkoutTrustUpdates(
  members: ReadonlyArray<CheckoutTrustMember>,
  trusted: boolean,
) {
  return members.map((member) => ({
    environmentId: member.environmentId,
    input: {
      projectId: member.id,
      workspaceSettings: {
        expectedRevision: member.workspaceSettings?.revision ?? 0,
        trustCheckoutSettings: trusted,
      },
    },
  }));
}

const DESCRIPTION =
  "On, Cursor, Claude and Gemini load the agent settings this checkout carries: its rules files (AGENTS.md, CLAUDE.md, .cursor/rules), hooks and project MCP servers. Off, they load none of them, Claude also leaves out your own MCP servers, and Cursor also leaves out your own Cursor plugins. Claude Agent and Cursor from the ACP Registry do not start while it is off. A project Persi clones from a URL starts off, as does a cloned folder an agent adds as a project. Codex uses its own trust settings; OpenCode and other agents have none, so their own sessions are not covered. Titles, commit messages and other text written by any other agent are written in an empty folder while it is off. A change applies to an idle thread on its next message.";

export interface ProjectCheckoutTrustSettingsViewProps {
  readonly members: ReadonlyArray<CheckoutTrustMember>;
  readonly label: (environmentId: EnvironmentId) => string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onChange: (trusted: boolean) => void;
}

export function ProjectCheckoutTrustSettingsView(props: ProjectCheckoutTrustSettingsViewProps) {
  const tx = useTx();
  const locale = useLocale();
  if (props.members.length === 0) return null;
  const value = checkoutTrustValue(props.members);
  const words = mixedSwitchWords(
    props.members.map((member) => ({
      label: props.label(member.environmentId),
      on: projectTrustsCheckoutSettings(member.workspaceSettings),
    })),
    "project",
    locale,
  );
  return (
    <SettingsSection title="Checkout trust">
      <SettingsRow
        title="Trust this checkout's agent settings"
        description={DESCRIPTION}
        control={
          <Switch
            aria-label={tx("Trust this checkout's agent settings")}
            mixed={value === "mixed"}
            mixedWords={words}
            checked={value === "on"}
            disabled={props.pending}
            onCheckedChange={(checked) => props.onChange(checkoutTrustChoice(value, checked))}
          />
        }
      />
      {props.error ? (
        <p role="alert" className="px-3 pb-3 text-xs text-destructive-foreground sm:px-4">
          {props.error}
        </p>
      ) : null}
    </SettingsSection>
  );
}

/**
 * Settings > Projects > Project: whether Cursor, Claude and Gemini load the
 * agent settings this project's checkout carries. One choice for the project,
 * written to every machine with a copy. Agents cannot change it.
 */
export function ProjectCheckoutTrustSettings({
  members,
}: {
  readonly members: ReadonlyArray<EnvironmentProject>;
}) {
  const machines = useLinkMachines();
  const update = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (trusted: boolean) => {
    setPending(true);
    const failures: string[] = [];
    for (const request of checkoutTrustUpdates(members, trusted)) {
      const result = await update(request);
      if (result._tag === "Failure") {
        const cause = squashAtomCommandFailure(result);
        failures.push(
          `${machines.label(request.environmentId)}: ${cause instanceof Error ? cause.message : "try again in a moment."}`,
        );
      }
    }
    setPending(false);
    setError(failures.length > 0 ? failures.join(" ") : null);
  };
  return (
    <ProjectCheckoutTrustSettingsView
      members={members}
      label={(environmentId) => machines.label(environmentId)}
      pending={pending}
      error={error}
      onChange={(trusted) => void change(trusted)}
    />
  );
}
