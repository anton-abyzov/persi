import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { splitWindowTitle } from "./usageRingGroups";

/**
 * A window's name in a narrow column. Only the group gives way to an
 * ellipsis: the part that tells two windows of one group apart stays whole.
 * Hovering shows the whole name.
 */
export function WindowLabel({ title }: { readonly title: string }) {
  const { group, name } = splitWindowTitle(title);
  // The group has no width of its own: it takes what the name leaves, so a
  // column sized to its content is never narrower than the name.
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          group === null ? (
            <span className="truncate text-muted-foreground" />
          ) : (
            <span
              className="flex min-w-0 flex-1 gap-1 overflow-hidden text-muted-foreground"
              data-window-label={title}
            />
          )
        }
      >
        {group === null ? (
          title
        ) : (
          <>
            <span className="w-0 min-w-0 flex-1 truncate">{group}</span>
            <span className="sr-only">: </span>
            <span className="max-w-[7rem] shrink-0 truncate">{name}</span>
          </>
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{title}</TooltipPopup>
    </Tooltip>
  );
}
