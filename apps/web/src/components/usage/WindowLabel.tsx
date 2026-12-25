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
  return (
    <span className="flex min-w-0 gap-1 text-muted-foreground" title={title} data-window-label>
      <span className="truncate">{group}</span>
      <span className="shrink-0">{name}</span>
    </span>
  );
}
