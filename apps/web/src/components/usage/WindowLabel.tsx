import { splitWindowTitle } from "./usageRingGroups";

/**
 * A window's name in a narrow column. Only the group gives way to an
 * ellipsis: the part that tells two windows of one group apart stays whole.
 */
export function WindowLabel({ title }: { readonly title: string }) {
  const { group, name } = splitWindowTitle(title);
  if (group === null) {
    return (
      <span className="truncate text-muted-foreground" title={title}>
        {title}
      </span>
    );
  }
  // The group has no width of its own: it takes what the name leaves, so a
  // column sized to its content is never narrower than the name.
  return (
    <span
      className="flex min-w-0 flex-1 gap-1 overflow-hidden text-muted-foreground"
      title={title}
      data-window-label
    >
      <span className="w-0 min-w-0 flex-1 truncate">{group}</span>
      <span className="sr-only">: </span>
      <span className="max-w-[7rem] shrink-0 truncate">{name}</span>
    </span>
  );
}
