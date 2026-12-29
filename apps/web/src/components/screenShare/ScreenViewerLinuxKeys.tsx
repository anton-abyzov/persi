/**
 * 2018: the Keys menu while this device controls a Linux machine. It reads no named actions, so
 * each item presses the keys themselves. On a device with a Command key, a line says where
 * Command and Option go.
 */
import type { ScreenShareInputEvent } from "@specweave-studio/contracts";
import { ChevronDownIcon, KeyboardIcon } from "lucide-react";
import { useRef, type RefObject } from "react";

import { useTx } from "../../i18n";
import { Button } from "../ui/button";
import { Menu, MenuHint, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SCREEN_VIEWER_LINUX_KEYS, screenViewerPressEvents } from "./screenViewerPlatform.logic";
import {
  screenViewerKeysMenuFocus,
  type ScreenViewerKeysMenuClose,
} from "./screenViewerShortcuts.logic";

export function ScreenViewerLinuxKeys({
  machine,
  commandIsControl,
  onSendKeys,
  pictureRef,
}: {
  machine: string;
  /** This device has a Command key, which goes as Control. */
  commandIsControl: boolean;
  onSendKeys: (events: ReadonlyArray<ScreenShareInputEvent>) => void;
  /** The picture, which gets the keyboard back when the menu closes, as with a Mac's Keys menu. */
  pictureRef?: RefObject<HTMLElement | null>;
}) {
  const tx = useTx();
  const menuClose = useRef<ScreenViewerKeysMenuClose>("plain");
  const menuReason = useRef<string | undefined>(undefined);
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-1 sm:px-4"
      data-screen-linux-keys=""
    >
      <Menu
        onOpenChange={(open, details) => {
          if (open) menuClose.current = "plain";
          menuReason.current = open ? undefined : details.reason;
        }}
        onOpenChangeComplete={(open) => {
          if (
            !open &&
            screenViewerKeysMenuFocus(menuClose.current, menuReason.current) === "picture"
          )
            pictureRef?.current?.focus({ preventScroll: true });
        }}
      >
        <MenuTrigger
          render={<Button size="compact" variant="ghost" />}
          aria-label={tx("Keys")}
          data-screen-keys-menu=""
        >
          <KeyboardIcon />
          {tx("Keys")}
          <ChevronDownIcon className="size-3 opacity-50" />
        </MenuTrigger>
        <MenuPopup
          align="start"
          finalFocus={() =>
            screenViewerKeysMenuFocus(menuClose.current, menuReason.current) === "trigger"
          }
        >
          {SCREEN_VIEWER_LINUX_KEYS.map((item) => (
            <MenuItem
              key={item.name}
              onClick={() => {
                menuClose.current = "action";
                onSendKeys(screenViewerPressEvents(item.codes));
              }}
              data-screen-linux-key={item.name}
            >
              {tx(item.label)}
            </MenuItem>
          ))}
          {commandIsControl ? (
            <>
              <MenuSeparator />
              <MenuHint data-screen-command-control="">
                {tx("Command is Control on {machine}, and Option is Alt.", { machine })}
              </MenuHint>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
}
