import { THREAD_GROUP_PAGE, THREAD_GROUP_PAGE_STEP } from "../../../studio/shellModel";
import { Button } from "../../ui/button";

/** "Show more" while a group has rows past its cap, "Show fewer" once it shows them all. */
export function ThreadGroupPager(props: {
  /** Rows the group could show, and how many it shows now. */
  readonly available: number;
  readonly limit: number;
  readonly hidden: number;
  /** Whose rows these are, for a screen reader: "Failed", "older Failed". */
  readonly label: string;
  /** A search shows every row, so there is nothing to take back. */
  readonly canShowFewer: boolean;
  readonly onLimit: (limit: number) => void;
}) {
  if (props.hidden > 0) {
    return (
      <Button
        variant="outline"
        size="xs"
        className="mx-auto mt-0.5 mb-1 flex w-fit"
        data-thread-group-pager
        onClick={() => props.onLimit(props.limit + THREAD_GROUP_PAGE_STEP)}
      >
        Show more
        <span className="sr-only">
          , {Math.min(props.hidden, THREAD_GROUP_PAGE_STEP)} of {props.hidden} hidden {props.label}{" "}
          threads
        </span>
      </Button>
    );
  }
  if (!props.canShowFewer || props.available <= THREAD_GROUP_PAGE) return null;
  return (
    <Button
      variant="outline"
      size="xs"
      className="mx-auto mt-0.5 mb-1 flex w-fit"
      data-thread-group-pager
      onClick={() => props.onLimit(THREAD_GROUP_PAGE)}
    >
      Show fewer
    </Button>
  );
}
