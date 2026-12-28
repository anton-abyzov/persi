// The Share files dialog with its link forms, over one invented machine (2080). Query:
//   ?scene=links-off|links-on|not-linked|signed-out|no-access|offline|refused|single-page
//          |preview-error|excluded&theme=light|dark
// verify.mjs opens each scene, clicks through it and takes screenshots.
import { EnvironmentId, ProjectId, type ShareSelectionItem } from "@specweave-studio/contracts";
import { createRoot } from "react-dom/client";

import { LinkReceipts } from "../../src/components/shareBundles/LinkGrantDialog";
import { ShareDialog } from "../../src/components/shareBundles/ShareDialog";
import { setLocalePreference } from "../../src/i18n";
import { ENVIRONMENT, scene, TITLE } from "./mocks";
import "./fixture.css";

document.documentElement.classList.toggle(
  "dark",
  new URLSearchParams(location.search).get("theme") === "dark",
);
setLocalePreference("en");

const pageItem = { kind: "html-render", threadId: "thread", attachmentId: "page-attachment" };
const fileItem = { kind: "path", relativePath: "docs" };
const items = (scene === "single-page"
  ? [pageItem]
  : scene === "links-off"
    ? [pageItem]
    : [fileItem]) as unknown as ShareSelectionItem[];

createRoot(document.getElementById("root")!).render(
  <section data-scene={scene} className="p-6">
    <LinkReceipts>
      <ShareDialog
        environmentId={EnvironmentId.make(ENVIRONMENT)}
        projectId={ProjectId.make("project")}
        workspaceRoot="/work/release-notes"
        items={items}
        name={TITLE}
        onClose={() => {
          document.body.dataset.closed = "true";
        }}
      />
    </LinkReceipts>
  </section>,
);
