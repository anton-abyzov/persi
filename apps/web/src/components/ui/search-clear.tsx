"use client";

import { XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useTx } from "../../i18n";
import { Button } from "./button";

/** The field a clear button sits beside: the nearest text input around it. */
function fieldBeside(button: HTMLElement): HTMLInputElement | null {
  for (let node = button.parentElement; node !== null; node = node.parentElement) {
    const field = node.querySelector<HTMLInputElement>(
      "input:not([type=checkbox], [type=radio], [type=hidden])",
    );
    if (field) return field;
  }
  return null;
}

/**
 * Empties a field as if the person had deleted its text, so the field's own
 * onChange resets everything that follows the query (page, timers, popups).
 */
function clearField(field: HTMLInputElement) {
  // React patches `value` on the element; the prototype's setter lets it see the change.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "");
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * The X at the end of a search or filter field: one press empties the field and
 * leaves the keyboard in it. Nothing while the field is empty. `Input` with
 * `type="search"` draws it by itself; a bare `<input>` places it as a sibling.
 */
export function SearchClearButton({
  value,
  onClear,
  overlay = false,
  className,
}: {
  readonly value: string;
  /** Extra work before the field empties, such as turning its microphone off. */
  readonly onClear?: (() => void) | undefined;
  /** Sit over the end of the field instead of beside it; the parent is `relative`. */
  readonly overlay?: boolean;
  readonly className?: string;
}) {
  const tx = useTx();
  if (value === "") return null;
  return (
    <Button
      type="button"
      size="icon-micro"
      variant="ghost-muted"
      className={cn("shrink-0", overlay && "absolute inset-y-0 end-1.5 z-10 my-auto", className)}
      aria-label={tx("Clear search")}
      data-search-clear=""
      // Focus never leaves the field, so a phone keeps its keyboard up.
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        const field = fieldBeside(event.currentTarget);
        onClear?.();
        if (!field) return;
        clearField(field);
        field.focus();
      }}
    >
      <XIcon className="size-3" aria-hidden />
    </Button>
  );
}
