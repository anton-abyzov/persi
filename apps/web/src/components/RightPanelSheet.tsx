import { type ReactNode, useContext } from "react";

import { cn } from "~/lib/utils";
import { InViewerOverlay } from "~/viewerOverlayStore";

import { Sheet, SheetPopup } from "./ui/sheet";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  /** Fills the width, for a browser tab shown full size. */
  maximized?: boolean;
  onClose: () => void;
}) {
  // Beside a large view it would open unseen behind that view and take the keyboard.
  if (useContext(InViewerOverlay)) return null;
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
    >
      <SheetPopup
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        className={cn(
          "wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]",
          props.maximized
            ? "w-full max-w-none border-s-0"
            : "w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0",
        )}
      >
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
