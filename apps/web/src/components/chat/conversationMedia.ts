import { createContext } from "react";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

/**
 * The conversation's own media dialog. A card in the timeline opens media here,
 * so what it opened stays when the card folds or scrolls out of the list.
 */
export const ConversationMedia = createContext<
  ((preview: ExpandedImagePreview) => void) | undefined
>(undefined);
