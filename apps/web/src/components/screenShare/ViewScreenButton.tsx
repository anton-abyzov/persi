/**
 * "View screen" on another machine's card (1490). Shown only where that
 * machine says it can share its screen. Whether it does is decided there: by
 * its switch, and by a person at it the first time. The button says so when that
 * machine's screen cannot be viewed now, and then opens the card's screen line
 * instead of a viewer (2081).
 *
 * In the desktop app the screen opens in a window of its own, one per machine
 * (1519), so several machines can be watched side by side; "View in this
 * window" keeps the view over this window. A browser tab has no windows to
 * open and shows the view over the page.
 */
import type { EnvironmentId } from "@specweave-studio/contracts";
import { LIVE_AGENT_NAME } from "@specweave-studio/shared/liveAgent/names";
import { ChevronDownIcon, MonitorIcon } from "lucide-react";
import { useContext, useState } from "react";

import { useTx } from "../../i18n";
import { useServerConfigs } from "../../state/entities";
import { Button } from "../ui/button";
import { Dialog, DialogOverlayPopup } from "../ui/dialog";
import { Group } from "../ui/group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ScreenViewerRun } from "./ScreenViewerRun";
import {
  machineReadinessModel,
  viewScreenAction,
  viewScreenState,
} from "./screenShareReadiness.logic";
import { OpenScreenLine, useMachineReadiness } from "./useMachineReadiness";

/** The viewer over the window. Closing it ends the view. */
function ScreenViewerDialog({
  environmentId,
  machine,
  open,
  onClose,
}: {
  environmentId: EnvironmentId;
  machine: string;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      modal={false}
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogOverlayPopup
        // A press beside the card does not end a view someone is watching; End and Escape do.
        onBackdropClick={() => {}}
        aria-label={`Screen of ${machine}`}
        data-screen-viewer-overlay=""
      >
        {open ? (
          <ScreenViewerRun environmentId={environmentId} machine={machine} onClose={onClose} />
        ) : null}
      </DialogOverlayPopup>
    </Dialog>
  );
}

const NAME_MAX = 120;

export function ViewScreenButton({
  environmentId,
  name,
}: {
  environmentId: EnvironmentId;
  /** The machine's name, as its card shows it. */
  name: string;
}) {
  const tx = useTx();
  const configs = useServerConfigs();
  const [open, setOpen] = useState(false);
  const openScreenLine = useContext(OpenScreenLine);
  const environment = configs.get(environmentId)?.environment;
  const shares = environment?.capabilities.screenShare === true;
  const { connected, answer } = useMachineReadiness(environmentId, { enabled: shares });
  if (!shares) return null;
  const state = viewScreenState(answer, connected);
  const action = viewScreenAction(state);
  const openViewer = window.desktopBridge?.screenShare?.openViewer;

  // A state, not an action: it rests quieter than the buttons beside it and says why on hover.
  const quiet = action.press === "line";
  const model =
    quiet && answer !== undefined
      ? machineReadinessModel(answer, name, environment?.platform.os)
      : null;
  const why = model ? (model.lines[0] ?? model.summary) : null;

  const button = (view: () => void) => (
    <Tooltip disabled={why === null}>
      <TooltipTrigger
        delay={200}
        render={
          <Button
            size="xs"
            variant={quiet ? "ghost-muted" : "outline"}
            disabled={!action.enabled}
            onClick={quiet ? openScreenLine : view}
            data-view-screen=""
            data-view-screen-state={state}
          />
        }
      >
        <MonitorIcon />
        {tx(action.label)}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-72">
        {why ? tx(why.text, why.params) : null}
      </TooltipPopup>
    </Tooltip>
  );
  // Drawn in every state: a view someone is watching must outlive a change of the button.
  const inThisWindow = (
    <ScreenViewerDialog
      environmentId={environmentId}
      machine={name}
      open={open}
      onClose={() => setOpen(false)}
    />
  );
  if (openViewer === undefined)
    return (
      <>
        {button(() => setOpen(true))}
        {inThisWindow}
      </>
    );

  const inOwnWindow = () => {
    void openViewer({ environmentId, name: name.slice(0, NAME_MAX) }).then(
      (result) => {
        if (result === "limit")
          toastManager.add({
            type: "info",
            title: tx("Too many screens are open"),
            description: tx("Close one of the screen windows, then open this one again."),
          });
        else if (result === "busy")
          toastManager.add({
            type: "info",
            title: tx("{name} is using this screen", { name: LIVE_AGENT_NAME }),
            description: tx("Stop {name}, then open the screen window again.", {
              name: LIVE_AGENT_NAME,
            }),
          });
        else if (result === "failed" || result === "invalid")
          toastManager.add({ type: "error", title: tx("Could not open the screen window") });
      },
      () => toastManager.add({ type: "error", title: tx("Could not open the screen window") }),
    );
  };
  return (
    <>
      <Group>
        {button(inOwnWindow)}
        {action.ways ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="outline"
                  aria-label={tx("More ways to view")}
                  data-view-screen-more=""
                >
                  <ChevronDownIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={inOwnWindow}>{tx("View in its own window")}</MenuItem>
              <MenuItem onClick={() => setOpen(true)} data-view-screen-here="">
                {tx("View in this window")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </Group>
      {inThisWindow}
    </>
  );
}
