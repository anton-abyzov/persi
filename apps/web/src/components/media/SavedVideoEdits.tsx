import { lazy, Suspense, useCallback, useEffect } from "react";
import { toastManager } from "../ui/toast";
import { resumeVideoEdit } from "./protectVideoSession";
import { interruptedVideoEdits, useResumedVideoEdit } from "./videoEdits";

const ExpandedImageDialog = lazy(() =>
  import("../chat/ExpandedImageDialog").then((module) => ({ default: module.ExpandedImageDialog })),
);

/**
 * Brings back saved video edits. The shell owns it, so an edit opens again after
 * its thread was archived or deleted, and one that was open when the app quit
 * or updated is offered when the app is back.
 */
export function SavedVideoEdits() {
  const edit = useResumedVideoEdit((state) => state.edit);
  const visit = useResumedVideoEdit((state) => state.visit);
  const resume = useResumedVideoEdit((state) => state.resume);
  const close = useCallback(() => resume(null), [resume]);
  useEffect(() => {
    let gone = false;
    void interruptedVideoEdits().then((edits) => {
      if (gone) return;
      for (const found of edits.slice(0, 3)) {
        const offer = toastManager.add({
          type: "info",
          title: "Unfinished video edit",
          description: found.item.name,
          timeout: 0,
          actionProps: {
            children: "Resume",
            onClick: () => resumeVideoEdit(found, () => toastManager.close(offer)),
          },
        });
      }
    });
    return () => {
      gone = true;
    };
  }, []);
  if (!edit) return null;
  return (
    <Suspense fallback={null}>
      <ExpandedImageDialog
        key={visit}
        preview={{ images: [edit.item], index: 0 }}
        savedEdit={edit}
        onClose={close}
      />
    </Suspense>
  );
}
