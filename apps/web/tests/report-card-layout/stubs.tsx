// Stand-ins for what the report card reads from the running app. The card, its buttons and
// the app's stylesheet are the real ones.
import { Button } from "../../src/components/ui/button";
import { useTx } from "../../src/i18n";

const PAGE = "data:text/html,<p>page</p>";

export const useAssetUrlState = (environmentId: string | null) =>
  environmentId === null
    ? { _tag: "Initial" }
    : { _tag: "Success", url: PAGE, expiresAt: Date.now() + 3_600_000 };
export const useAssetUrlRefresh = () => async () => PAGE;
export const isTransientAssetFailure = () => false;
export const useFilesystemReadAccess = () => ({ canReadFiles: false });
export const useViewerOverlay = () => null;
export const useViewerOverlayStore = { getState: () => ({ setThreadCollapsed: () => undefined }) };
export const useRightPanelStore = { getState: () => ({ openPage: () => undefined }) };

/** The Share button as `ShareDialog.tsx` renders it for a project thread. */
export function SharePageButton() {
  const tx = useTx();
  return (
    <Button size="sm" variant="outline">
      {tx("Share…")}
    </Button>
  );
}

/** The report's page: a few lines of text in place of the sandboxed frame. */
export function HtmlRenderDocument(props: { title: string }) {
  return (
    <div style={{ font: "14px/1.6 system-ui" }}>
      <p style={{ fontSize: 20, fontWeight: 600 }}>{props.title}</p>
      <p>Summary of the work, the checks that ran and the files that changed.</p>
    </div>
  );
}
export type HtmlRenderFileTarget = never;
