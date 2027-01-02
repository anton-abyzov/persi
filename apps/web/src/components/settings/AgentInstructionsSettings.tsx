import { useTx } from "../../i18n";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  ClaudeWorkflowMode,
  DEFAULT_SERVER_SETTINGS,
  ResponseStyle,
} from "@specweave-studio/contracts";

import { requestConfirmDialog } from "../../confirmDialog";
import { RESPONSE_STYLE_LABELS } from "../../responseStyle";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { CharacterCount } from "../ui/character-count";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting } from "./settingsSearch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  agentInstructionPreviews,
  instructionValuesAreMixed,
  previewAgentInstructions,
  type AgentInstructionPreview,
} from "./agentInstructionsSettings.logic";

const WORKFLOW_MODES = {
  disabled: "Disabled",
  "on-request": "On request",
  automatic: "Automatic",
} satisfies Record<ClaudeWorkflowMode, string>;

function ResponseStyleSettings() {
  const tx = useTx();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["responseStyle"]);
  return (
    <SettingsSection title={tx("Response style")}>
      <SettingsRow
        serverScoped
        settingKeys={["responseStyle"]}
        {...searchableSetting("response-style")}
        description="Concise agents lead with the result in a few plain sentences and send coordinators the outcome and the path or link that proves it instead of a replay of their steps. Detailed agents explain their steps. Errors, failing tests and security warnings stay complete either way."
        resetAction={
          mixed || settings.responseStyle !== DEFAULT_SERVER_SETTINGS.responseStyle ? (
            <SettingResetButton
              label={tx("response style")}
              onClick={() => update({ responseStyle: DEFAULT_SERVER_SETTINGS.responseStyle })}
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : settings.responseStyle}
            onValueChange={(value) => {
              if (ResponseStyle.literals.includes(value as ResponseStyle))
                update({ responseStyle: value as ResponseStyle });
            }}
          >
            <SelectTrigger size="sm" aria-label={tx("Response style")}>
              <SelectValue>
                {(value: ResponseStyle | null) =>
                  value === null ? "Mixed" : RESPONSE_STYLE_LABELS[value]
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {ResponseStyle.literals.map((style) => (
                <SelectItem key={style} value={style}>
                  {RESPONSE_STYLE_LABELS[style]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <p className="px-3 pb-3 text-sm text-muted-foreground sm:px-4">
        {tx(
          "Changes what coordinators, workers and threads write, for every provider. The reply button in a thread or project header sets it for that project. The Show setting only changes how much of their work is shown. New turns use the saved style.",
        )}
      </p>
    </SettingsSection>
  );
}

function ClaudeWorkflowSettings() {
  const tx = useTx();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["claudeWorkflowMode"]);
  return (
    <SettingsSection title="Claude workflows">
      <SettingsRow
        serverScoped
        settingKeys={["claudeWorkflowMode"]}
        {...searchableSetting("claude-workflow-mode")}
        description="Disabled prevents native workflows and Ultracode. On request starts them when you ask. Automatic turns Ultracode on for threads that leave it unset. A model's own Ultracode toggle and its reasoning effort are set in the model picker."
        resetAction={
          mixed || settings.claudeWorkflowMode !== DEFAULT_SERVER_SETTINGS.claudeWorkflowMode ? (
            <SettingResetButton
              label={tx("Claude workflow mode")}
              onClick={() =>
                update({ claudeWorkflowMode: DEFAULT_SERVER_SETTINGS.claudeWorkflowMode })
              }
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : settings.claudeWorkflowMode}
            onValueChange={(value) => {
              if (ClaudeWorkflowMode.literals.includes(value as ClaudeWorkflowMode))
                update({ claudeWorkflowMode: value as ClaudeWorkflowMode });
            }}
          >
            <SelectTrigger size="sm" aria-label={tx("Claude workflow mode")}>
              <SelectValue>
                {(value: ClaudeWorkflowMode | null) =>
                  value === null ? tx("Mixed") : tx(WORKFLOW_MODES[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {ClaudeWorkflowMode.literals.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {tx(WORKFLOW_MODES[mode])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <p className="px-3 pb-3 text-sm text-muted-foreground sm:px-4">
        {tx(
          "Applies to Claude Code providers with native workflow support. Workers already running keep their launch settings.",
        )}
      </p>
    </SettingsSection>
  );
}

function InstructionEditor({
  previews,
}: {
  readonly previews: readonly AgentInstructionPreview[];
}) {
  const tx = useTx();
  const countId = useId();
  const project = previews[0]?.projectId !== null;
  const mixed = instructionValuesAreMixed(previews);
  const initial = mixed ? "" : (previews[0]?.editableInstructions ?? "");
  const [draft, setDraft] = useState(initial);
  const [hasDraft, setHasDraft] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const edited = useRef(false);
  const mounted = useRef(true);
  const resetting = useRef(false);
  const resetContainerRef = useRef<HTMLSpanElement | null>(null);
  const canWrite = useScopedSettingsWriteAllowed();
  const update = useUpdateScopedSettings();
  const label = project ? "Project instructions" : "Global instructions";
  // A project adds to the global rules; both start empty, so reset clears either.
  const resetValue = project ? "" : DEFAULT_SERVER_SETTINGS.agentInstructions;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const handleReset = async () => {
    if (!canWrite || resetting.current) return;
    resetting.current = true;
    try {
      if (mixed && previews.length > 1) {
        setIsResetting(true);
        const message = project
          ? `Clear different project instructions on ${previews.length} targets?`
          : `Clear different global instructions on ${previews.length} environments?`;
        const confirmed =
          (await requestConfirmDialog(message, {
            variant: "destructive",
            confirmLabel: "Clear all",
          })) ??
          (typeof window !== "undefined" && typeof window.confirm === "function"
            ? window.confirm(message)
            : false);
        if (!confirmed || !mounted.current) return;
      }
      update({ agentInstructions: resetValue });
      setDraft(resetValue);
      setHasDraft(false);
      edited.current = false;
    } finally {
      resetting.current = false;
      if (mounted.current) setIsResetting(false);
    }
  };

  return (
    <SettingsSection title="Agent instructions">
      <SettingsRow
        serverScoped
        settingKeys={["agentInstructions"]}
        {...searchableSetting("agent-instructions")}
        title={label}
        description={
          project
            ? tx(
                "Additional rules for this project. Global instructions are always included before these additions.",
              )
            : tx(
                "Your own rules, sent with every coordinator and worker request, on every provider, in every project on each selected environment. Empty by default.",
              )
        }
        mixed={mixed}
        resetAction={
          canWrite && (mixed || initial !== resetValue) ? (
            <span
              ref={resetContainerRef}
              className="inline-flex"
              onMouseDown={(event) => event.preventDefault()}
            >
              <SettingResetButton
                label={tx("agent instructions")}
                disabled={isResetting}
                onClick={() => void handleReset()}
              />
            </span>
          ) : null
        }
      >
        <div className="mt-3 space-y-3 pb-3.5">
          <Textarea
            aria-label={label}
            rows={project ? 6 : 10}
            maxLength={AGENT_INSTRUCTIONS_MAX_LENGTH}
            aria-describedby={countId}
            value={draft}
            disabled={!canWrite}
            placeholder={
              mixed
                ? tx("Mixed. Enter instructions to apply to all selected targets.")
                : project
                  ? tx("Add project conventions, goals, and verification rules.")
                  : tx("Add your working preferences and shared rules.")
            }
            onChange={(event) => {
              const value = event.target.value;
              const nextEdited = !mixed || value.trim().length > 0;
              edited.current = nextEdited;
              setHasDraft(nextEdited);
              setDraft(value);
            }}
            onBlur={(event) => {
              const related = event?.relatedTarget;
              if (
                resetting.current ||
                (typeof Node !== "undefined" &&
                  related instanceof Node &&
                  resetContainerRef.current?.contains(related))
              ) {
                return;
              }
              if (canWrite && edited.current && draft.trim() !== initial)
                update({ agentInstructions: draft.trim() });
              edited.current = false;
            }}
          />
          <CharacterCount
            id={countId}
            className="-mt-2"
            value={draft}
            max={AGENT_INSTRUCTIONS_MAX_LENGTH}
          />
          <p className="text-sm text-muted-foreground">
            {tx(
              "Persi adds its own rules (response style, safety and orchestration) after these; editing or clearing this text never removes them. Native project instructions remain included. These reach every coordinator and worker on Claude Code, Codex, Grok Build, OpenCode and ACP agents, and Claude workflow workers. New sessions and resumed turns use the saved rules; running workers keep their launch context.",
            )}
          </p>
          <details className="rounded-md border border-border px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium">
              {tx("Effective instructions preview")}
            </summary>
            <div className="mt-3 space-y-4">
              {previews.map((preview) => (
                <div key={preview.key}>
                  {previews.length > 1 ? (
                    <h3 className="mb-1 text-sm font-medium">{preview.label}</h3>
                  ) : null}
                  <p className="mb-2 text-xs text-muted-foreground">
                    {preview.projectId === null
                      ? tx("Global instructions")
                      : tx("Global instructions + project additions")}
                  </p>
                  <pre
                    className="whitespace-pre-wrap break-words rounded bg-muted/40 p-3 text-xs"
                    aria-label={tx("Effective instructions for {label}", { label: preview.label })}
                  >
                    {previewAgentInstructions(preview, hasDraft ? draft : undefined) ||
                      "No additional agent instructions."}
                  </pre>
                </div>
              ))}
            </div>
          </details>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

/** `modelSections`: the default and text generation models, which the Agents page shows. */
export function AgentInstructionsSettings({
  modelSections = null,
}: { readonly modelSections?: ReactNode } = {}) {
  const tx = useTx();
  const { targets, connectedEnvironments } = useSettingsScope();
  const previews = agentInstructionPreviews(targets, connectedEnvironments);
  const editorKey = JSON.stringify(
    previews.map((preview) => [
      preview.key,
      preview.globalInstructions,
      preview.projectInstructions,
    ]),
  );
  return (
    <SettingsPageContainer>
      {previews.length > 0 ? (
        <InstructionEditor key={editorKey} previews={previews} />
      ) : (
        <p className="px-3 text-sm text-muted-foreground">
          {tx("Connect a selected environment to edit agent instructions.")}
        </p>
      )}
      {modelSections}
      <ResponseStyleSettings />
      <ClaudeWorkflowSettings />
    </SettingsPageContainer>
  );
}
