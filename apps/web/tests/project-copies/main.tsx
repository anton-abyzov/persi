// Headless state-matrix harness for recognizing existing project copies (1543).
// Query: ?view=<state>&theme=light|dark
import { EnvironmentId } from "@specweave-studio/contracts";
import { createRoot } from "react-dom/client";

import { AddToMachineDialog } from "../../src/components/chat/AddToMachineDialog";
import { ProjectOrchestratorSwitcher } from "../../src/components/studio/OrchestratorSwitcher";
import { setLocalePreference } from "../../src/i18n";
import { source, view } from "./mocks";
import "./fixture.css";

document.documentElement.classList.toggle(
  "dark",
  new URLSearchParams(location.search).get("theme") === "dark",
);
setLocalePreference("en");

const mini = EnvironmentId.make("mini");
const nothing = () => {};

function FixtureContent() {
  if (view === "machine-menu") {
    return (
      <div className="flex items-start p-4">
        <ProjectOrchestratorSwitcher
          project={source}
          projectTitle="Fortnite 3JS"
          label="M4"
          connected
          isThisDevice
          disconnectedLabel="Offline"
          current="m4:app-m4"
          copies={[
            {
              key: "m4:app-m4",
              machine: "M4",
              folder: "/Users/anton/Projects/github/fortnite-3js",
              role: "coordinator",
              main: true,
              rowRole: "linked",
              tag: null,
            },
            {
              key: "mini:app-mini",
              machine: "Mini",
              folder: "/srv/work/github/fortnite-3js",
              role: "workers",
              main: false,
              rowRole: "linked",
              tag: null,
            },
          ]}
          unknown={[]}
          savedMachineMissing={false}
          onView={(key) => {
            document.body.dataset.viewedMachine = key;
          }}
          onCopy={(ask) => {
            document.body.dataset.copyAsk = ask.kind;
          }}
        />
      </div>
    );
  }
  return (
    <AddToMachineDialog
      open
      onOpenChange={nothing}
      source={source}
      destinationEnvironmentId={mini}
      onAdded={(target) => {
        document.body.dataset.addedProjectId = target.projectId;
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <main data-view={view} className="min-h-screen bg-background p-4 text-foreground">
    <FixtureContent />
  </main>,
);
