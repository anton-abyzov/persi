import { lazy, Suspense, useCallback, useEffect } from "react";
import { toastManager } from "../ui/toast";
import { resumeVideoEdit } from "./protectVideoSession";
import { interruptedVideoEdits, useResumedVideoEdit } from "./videoEdits";

const ExpandedImageDialog = lazy(() =>
  import("../chat/ExpandedImageDialog").then((module) => ({ default: module.ExpandedImageDialog })),
);

/**
 * The shell's video editor. It opens a video picked anywhere in the app, and
 * brings back saved edits: one whose thread was archived or deleted opens
 * again, and one that was open when the app quit or updated is offered when
 * the app is back.
 */
export function SavedVideoEdits() {
  const edit = useResumedVideoEdit((state) => state.edit);
  const picked = useResumedVideoEdit((state) => state.picked);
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
  const item = edit?.item ?? picked?.item;
  if (!item) return null;
  return (
    <Suspense fallback={null}>
      <ExpandedImageDialog
        key={visit}
        preview={{ images: [item], index: 0 }}
        savedEdit={edit ?? undefined}
        startInEditor={picked !== null}
        threadRef={picked?.threadRef}
        origin={picked?.origin}
        onClose={close}
      />
    </Suspense>
  );
}
