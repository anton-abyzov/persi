import type { ComponentProps } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { linkifyQuestionPaths } from "./questionCard.logic";

/**
 * Question and decision card text. A question is written as short lines
 * (`Site: ...\nAmount: ...`), so a single line break stays a line break.
 */
export function QuestionMarkdown(props: Omit<ComponentProps<typeof ChatMarkdown>, "lineBreaks">) {
  return <ChatMarkdown {...props} text={linkifyQuestionPaths(props.text)} lineBreaks />;
}
