// The screens that offer to link an existing copy instead of making a second project (2038),
// on invented machines and projects. Query:
//   ?view=one-copy|several-copies|machine-picker|command-palette|folder-copy&theme=light|dark
// verify.mjs opens each view, asserts its buttons and takes one screenshot of each.
import { scopeProjectRef } from "@specweave-studio/client-runtime/environment";
import { EnvironmentId } from "@specweave-studio/contracts";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { AddToMachineDialog } from "../../src/components/chat/AddToMachineDialog";
import { DraftFolderCopy } from "../../src/components/chat/DraftFolderCopy";
import { DraftMachinePicker } from "../../src/components/chat/DraftMachinePicker";
import {
  findRepositoryCopies,
  RepositoryCopiesDialog,
  type RepositoryCopiesRequest,
} from "../../src/components/commandPaletteCopies";
import { DraftId, useComposerDraftStore } from "../../src/composerDraftStore";
import { setLocalePreference } from "../../src/i18n";
import { projects, REMOTE_URL, source, view, type View } from "./mocks";
import "./fixture.css";

document.documentElement.classList.toggle(
  "dark",
  new URLSearchParams(location.search).get("theme") === "dark",
);
setLocalePreference("en");

const m1 = EnvironmentId.make("m1");
const nothing = () => {};

/** Add to another machine: the destination has one copy, or several to pick from. */
function AddToMachine() {
  return (
    <AddToMachineDialog
      open
      onOpenChange={nothing}
      source={source}
      destinationEnvironmentId={m1}
      onAdded={nothing}
    />
  );
}

const draftId = DraftId.make("copy-link-draft");
const sendInFlightRef = { current: false };

/** The Run on menu of a draft of the project. verify.mjs opens it and walks to the copies. */
function MachinePicker() {
  return (
    <DraftMachinePicker
      draftId={draftId}
      disabled={false}
      sendInFlightRef={sendInFlightRef}
      onPendingChange={nothing}
    />
  );
}

/** What the command palette asks before it clones a repository another machine has. */
function repositoryRequest(): RepositoryCopiesRequest {
  const found = findRepositoryCopies({
    remoteUrl: REMOTE_URL,
    destination: m1,
    tracksClones: true,
    machines: [m1, source.environmentId].map((environmentId) => ({
      environmentId,
      label: environmentId,
      connected: true,
      supportsLink: true,
    })),
    projects,
  });
  if (found === null) throw new Error("The copy on studio-host was not found.");
  return {
    repository: "acme/release-notes",
    destination: "m1",
    found,
    open: async () => {},
    clone: async (linkWith) => {
      document.body.dataset.cloneLinkedWith = linkWith?.project.id ?? "none";
      return true;
    },
  };
}

const SECTIONS: Record<View, { readonly title: string; readonly render: () => ReactNode }> = {
  "one-copy": { title: "Add to another machine: one copy there", render: () => <AddToMachine /> },
  "several-copies": {
    title: "Add to another machine: several copies there",
    render: () => <AddToMachine />,
  },
  "machine-picker": { title: "Run on: several copies there", render: () => <MachinePicker /> },
  "command-palette": {
    title: "Clone a repository another machine has",
    render: () => <RepositoryCopiesDialog request={repositoryRequest()} onClose={nothing} />,
  },
  "folder-copy": {
    title: "Add a project with no Git remote",
    render: () => (
      <DraftFolderCopy
        project={source}
        machine={m1}
        seq={1}
        onClose={nothing}
        onLinked={nothing}
      />
    ),
  },
};

if (view === "machine-picker")
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      "copy-link-project",
      scopeProjectRef(source.environmentId, source.id),
      draftId,
      {},
    );

const section = SECTIONS[view];
createRoot(document.getElementById("root")!).render(
  <section data-view={view} aria-label={section.title} className="flex flex-col gap-2 p-6">
    <h1 className="px-3 font-medium text-foreground text-sm">{section.title}</h1>
    {section.render()}
  </section>,
);
