import { useRef } from "react";

/**
 * Wires one of the sheet's menus so the sheet hears when a row was picked and the menu has
 * closed. Esc, a click elsewhere and a page that hides close it too; those keep the menu's own
 * focus handling. The popup is passed on because it can still hold the focus at that moment.
 */
export function useMenuFocusReturn(onPicked: (popup: HTMLElement | null) => void) {
  const popupRef = useRef<HTMLDivElement>(null);
  const picked = useRef(false);
  return {
    popupRef,
    onOpenChange: (open: boolean, details: { readonly reason: string }) => {
      picked.current = !open && details.reason === "item-press";
    },
    onOpenChangeComplete: (open: boolean) => {
      if (open || !picked.current) return;
      picked.current = false;
      onPicked(popupRef.current);
    },
  };
}
