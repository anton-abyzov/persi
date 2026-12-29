// The app's viewer overlay on a host image, with the thread's artifact strip beside it. Query:
//   ?scenario=<name>   one of SCENARIOS in machine.ts
//   ?theme=light|dark
import { createRoot } from "react-dom/client";
import { MessageFileViewer } from "../../src/components/chat/ThreadArtifacts";
import { ViewerOverlayHost } from "../../src/components/ViewerOverlayHost";
import { resolveMarkdownFileLinkMeta } from "../../src/markdown-links";
import { AppAtomRegistryProvider } from "../../src/rpc/atomRegistry";
import { PATHS, threadRef, WORKSPACE } from "./files";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const links = PATHS.map((path) => resolveMarkdownFileLinkMeta(path, WORKSPACE)!);

createRoot(document.getElementById("root")!).render(
  <AppAtomRegistryProvider>
    <MessageFileViewer
      threadRef={threadRef}
      cwd={WORKSPACE}
      target={links[0]!}
      links={links}
      onClose={() => {}}
    />
    <ViewerOverlayHost />
  </AppAtomRegistryProvider>,
);
