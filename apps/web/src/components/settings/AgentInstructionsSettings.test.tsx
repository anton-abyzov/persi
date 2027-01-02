import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  LEGACY_DEFAULT_AGENT_INSTRUCTIONS,
  ProjectId,
} from "@specweave-studio/contracts";
import { StrictMode, act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ScopedSettingsPatch } from "./scopedSettings";
import {
  agentInstructionPreviews,
  instructionValuesAreMixed,
  previewAgentInstructions,
} from "./agentInstructionsSettings.logic";

const state = vi.hoisted(() => ({
  project: true,
  globalRules: ["Use headless browsers.", "Save verification evidence."],
  projectRules: ["Run project tests.", "Run project tests."],
  canWrite: true,
  workflowMode: "on-request" as "disabled" | "on-request" | "automatic",
  responseStyle: "concise" as "concise" | "detailed",
  mixedWorkflow: false,
  update: vi.fn<(patch: ScopedSettingsPatch) => void>(),
  confirm: vi.fn<(message: string, options?: unknown) => Promise<boolean> | undefined>(),
}));

function environments() {
  return state.globalRules.map((global, index) => ({
    environmentId: EnvironmentId.make(`env-${index}`),
    label: `Machine ${index + 1}`,
    serverConfig: {
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        agentInstructions: global,
        projectSettingsOverrides: { "project-1": { agentInstructions: state.projectRules[index] } },
      },
    },
  }));
}

function targets() {
  return environments().map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId: state.project ? ProjectId.make("project-1") : null,
  }));
}

vi.mock("../../confirmDialog", () => ({
  requestConfirmDialog: (...args: [string, unknown?]) => state.confirm(...args),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ targets: targets(), connectedEnvironments: environments() }),
}));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    claudeWorkflowMode: state.workflowMode,
    responseStyle: state.responseStyle,
  }),
  useScopedSettingsMixed: () => state.mixedWorkflow,
  useScopedSettingsWriteAllowed: () => state.canWrite,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock("./settingsSearch", () => ({ searchableSetting: (id: string) => ({ id, title: id }) }));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({
    children,
    control,
    resetAction,
  }: {
    children: ReactNode;
    control: ReactNode;
    resetAction: ReactNode;
  }) => (
    <div>
      {control}
      {resetAction}
      {children}
    </div>
  ),
  SettingResetButton: ({
    label,
    disabled,
    onClick,
  }: {
    label: string;
    disabled?: boolean;
    onClick: () => void;
  }) => (
    <button disabled={disabled} onClick={onClick}>
      Reset {label}
    </button>
  ),
}));
vi.mock("../ui/textarea", () => ({ Textarea: "textarea" }));
vi.mock("../ui/select", () => ({
  Select: ({
    children,
    onValueChange,
    value,
  }: {
    children: ReactNode;
    onValueChange: (value: string) => void;
    value: string;
  }) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
  SelectPopup: ({ children }: { children: ReactNode }) => children,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

import { AgentInstructionsSettings } from "./AgentInstructionsSettings";

let renderer: ReactTestRenderer | null = null;
function render(strict = false) {
  act(() => {
    renderer = create(
      strict ? (
        <StrictMode>
          <AgentInstructionsSettings />
        </StrictMode>
      ) : (
        <AgentInstructionsSettings />
      ),
    );
  });
}
function editor() {
  return renderer!.root.findByType("textarea");
}
function edit(value: string) {
  act(() => editor().props.onChange({ target: { value } }));
}
function blur(event: { relatedTarget?: unknown } = {}) {
  act(() => editor().props.onBlur(event));
}
/** Both pickers render as selects; tell them apart by the options they offer. */
function picker(option: string) {
  return renderer!.root
    .findAllByType("select")
    .find((select) => select.findAllByType("option").some((item) => item.props.value === option))!;
}
function previews() {
  return renderer!.root.findAllByType("pre").map((item) => item.children.join(""));
}
function resetButton(labelFragment: string) {
  return renderer!.root
    .findAllByType("button")
    .find((button) => button.children.join("").includes(labelFragment));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.project = true;
  state.globalRules = ["Use headless browsers.", "Save verification evidence."];
  state.projectRules = ["Run project tests.", "Run project tests."];
  state.canWrite = true;
  state.workflowMode = "on-request";
  state.responseStyle = "concise";
  state.mixedWorkflow = false;
  state.update.mockReset();
  state.confirm.mockReset();
  state.confirm.mockResolvedValue(true);
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  vi.unstubAllGlobals();
});

describe("agent instruction settings", () => {
  it("edits only project additions while showing each environment's global rules", () => {
    render();
    expect(editor().props.value).toBe("Run project tests.");
    expect(previews()[0]).toContain("Use headless browsers.");
    expect(previews()[1]).toContain("Save verification evidence.");
    edit("New project rule.");
    blur();
    expect(state.update).toHaveBeenCalledExactlyOnceWith({
      agentInstructions: "New project rule.",
    });
    expect(previews()[0]).toContain("Use headless browsers.");
    expect(previews()[0]).toContain("New project rule.");
    expect(previews()[1]).toContain("Save verification evidence.");
  });

  it("does not clear mixed project additions when the empty editor is untouched", () => {
    state.projectRules = ["First project rule.", "Second project rule."];
    render();
    expect(editor().props.value).toBe("");
    blur();
    expect(state.update).not.toHaveBeenCalled();
    expect(previews()[0]).toContain("First project rule.");
    expect(previews()[1]).toContain("Second project rule.");
  });

  it("does not wipe mixed global instructions when an accidental edit is cleared back to empty", () => {
    state.project = false;
    render();
    expect(editor().props.value).toBe("");
    edit("accidental");
    edit("   ");
    blur();
    expect(state.update).not.toHaveBeenCalled();
    expect(previews()[0]).toContain("Use headless browsers.");
    expect(previews()[1]).toContain("Save verification evidence.");
  });

  it("edits a single machine's global instructions directly without mixed state", () => {
    state.project = false;
    state.globalRules = ["Only on m4."];
    state.projectRules = ["Project addition."];
    render();
    expect(editor().props.value).toBe("Only on m4.");
    expect(previews()).toHaveLength(1);
    expect(previews()[0]).toContain("Only on m4.");
    expect(previews()[0]).not.toContain("Project addition.");
    edit("Only on m4, revised.");
    blur();
    expect(state.update).toHaveBeenCalledExactlyOnceWith({
      agentInstructions: "Only on m4, revised.",
    });
  });

  it("asks before resetting mixed instructions across multiple machines and preserves values on cancel", async () => {
    state.project = false;
    state.confirm.mockResolvedValueOnce(false);
    render(true);
    const button = resetButton("agent instructions");
    expect(button).toBeDefined();
    await act(async () => {
      await button!.props.onClick();
    });
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.update).not.toHaveBeenCalled();
    expect(previews()[0]).toContain("Use headless browsers.");
    expect(previews()[1]).toContain("Save verification evidence.");

    state.confirm.mockResolvedValueOnce(true);
    await act(async () => {
      await button!.props.onClick();
    });
    expect(state.confirm).toHaveBeenCalledTimes(2);
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ agentInstructions: "" });
  });

  it("does not blur-save an unsaved draft or queue duplicate dialogs when clicking Reset", async () => {
    state.project = false;
    let resolveConfirm!: (value: boolean) => void;
    state.confirm.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    render(true);
    edit("unsaved draft");

    const button = resetButton("agent instructions")!;
    const wrapper = renderer!.root.find(
      (node) => node.type === "span" && typeof node.props.onMouseDown === "function",
    );
    const preventDefault = vi.fn();
    act(() => {
      wrapper.props.onMouseDown({ preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    let firstClick!: Promise<void>;
    let secondClick!: Promise<void>;
    act(() => {
      firstClick = Promise.resolve(button.props.onClick());
      secondClick = Promise.resolve(button.props.onClick());
    });
    // Modal stealing focus from the textarea while confirmation is open must not blur-save the draft.
    blur();
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.update).not.toHaveBeenCalled();

    await act(async () => {
      resolveConfirm(false);
      await Promise.all([firstClick, secondClick]);
    });
    expect(state.update).not.toHaveBeenCalled();
  });

  it("disables instruction editing and hides reset without settings write permission", () => {
    state.canWrite = false;
    render();
    expect(editor().props.disabled).toBe(true);
    expect(resetButton("agent instructions")).toBeUndefined();
    edit("Unwritable rule.");
    blur();
    expect(state.update).not.toHaveBeenCalled();
  });

  it("sets workflow mode without changing reasoning effort or instructions", () => {
    render();
    act(() => picker("automatic").props.onChange({ target: { value: "automatic" } }));
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ claudeWorkflowMode: "automatic" });
  });

  it("defaults the response style to concise and switches it to detailed", () => {
    render();
    expect(picker("detailed").props.value).toBe("concise");
    expect(renderer!.root.findAllByProps({ children: "Reset response style" })).toHaveLength(0);
    act(() => picker("detailed").props.onChange({ target: { value: "detailed" } }));
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ responseStyle: "detailed" });
  });

  it("offers a reset back to concise once detailed is saved", () => {
    state.responseStyle = "detailed";
    render();
    expect(picker("detailed").props.value).toBe("detailed");
    act(() => {
      resetButton("response style")!.props.onClick();
    });
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ responseStyle: "concise" });
  });

  it("shows each global layer at environment scope without project additions", () => {
    state.project = false;
    render();
    expect(editor().props["aria-label"]).toBe("Global instructions");
    expect(previews()[0]).toContain("Use headless browsers.");
    expect(previews()[0]).not.toContain("Run project tests.");
    edit("New shared rule.");
    expect(previews().every((text) => text.includes("New shared rule."))).toBe(true);
  });

  it("reads raw layers rather than copying the effective global value into a project override", () => {
    const rows = agentInstructionPreviews(targets(), environments());
    expect(instructionValuesAreMixed(rows)).toBe(false);
    expect(previewAgentInstructions(rows[0]!)).toContain("Run project tests.");
    expect(rows[0]!.editableInstructions).not.toContain("Use headless browsers.");
  });

  it("shows a saved copy of the retired default as empty global instructions", () => {
    state.globalRules = [LEGACY_DEFAULT_AGENT_INSTRUCTIONS];
    state.projectRules = [""];
    const [row] = agentInstructionPreviews(
      targets().map((target) => ({ ...target, projectId: null })),
      environments(),
    );
    expect(row!.editableInstructions).toBe("");
    expect(previewAgentInstructions(row!)).toBe("");
  });
});
