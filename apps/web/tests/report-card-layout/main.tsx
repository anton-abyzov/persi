// Report cards as a thread shows them (1994): a report with all four header buttons, a short
// title, a stage card and an earlier version, inside #pane. verify.mjs sets #pane's width to
// stand for a thread pane and measures the headers. Query: ?theme=light|dark
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { createRoot } from "react-dom/client";

import { HtmlRenderFrame } from "../../src/components/chat/HtmlRenderFrame";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
// The desktop app's bridge, so "Install as app" shows; the install itself is not run here.
(window as unknown as { desktopBridge: object }).desktopBridge = {
  installArtifactApp: async () => ({ status: "cancelled" }),
};

const environmentId = "studio-host" as EnvironmentId;
const threadRef = { environmentId, threadId: "release-notes" as ThreadId };
// A page id of this thread, so "Pin to side panel" shows.
const page = (n: number) => `release-notes-0123456${n}-89ab-4cde-8f01-23456789abcd-html`;
const LONG = "Release notes film: cuts, post drafts and the research behind every claim in them";

function Fixture() {
  return (
    <div id="pane" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div data-case="report">
        <HtmlRenderFrame
          environmentId={environmentId}
          threadRef={threadRef}
          htmlRender={{ attachmentId: page(1), title: LONG, height: 140 }}
        />
      </div>
      <div data-case="short">
        <HtmlRenderFrame
          environmentId={environmentId}
          threadRef={threadRef}
          htmlRender={{ attachmentId: page(2), title: "Weekly report", height: 140 }}
        />
      </div>
      <div data-case="stage">
        <HtmlRenderFrame
          environmentId={environmentId}
          threadRef={threadRef}
          htmlRender={{ attachmentId: page(3), title: LONG, height: 140, stage: true }}
        />
      </div>
      <div data-case="earlier">
        <HtmlRenderFrame
          environmentId={environmentId}
          threadRef={threadRef}
          htmlRender={{ attachmentId: page(4), title: LONG, height: 140 }}
          replaced
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
