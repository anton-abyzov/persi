import type { ScopedThreadRef } from "@specweave-studio/contracts";
import { useCallback, useEffect, useState } from "react";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
import { revokeBlobPreviewUrl } from "../ChatView.logic";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { expandedImageKey, type ExpandedImagePreview } from "./ExpandedImagePreview";

function useVideoUrl(preview: ExpandedImagePreview | null, retained?: string | null) {
  const item = preview?.images[preview.index];
  const src = item?.type === "video" ? item.src : null;
  const owned = src && src !== retained ? src : undefined;
  useEffect(() => () => revokeBlobPreviewUrl(owned), [owned]);
  return src;
}

export function useMediaPreviews(threadRef: ScopedThreadRef | null) {
  const [expandedImage, setPrimary] = useState<ExpandedImagePreview | null>(null);
  const [incoming, setIncoming] = useState<ExpandedImagePreview | null>(null);
  const primaryUrl = useVideoUrl(expandedImage);
  useVideoUrl(incoming, primaryUrl);
  const closeIncoming = useCallback(() => setIncoming(null), []);
  const closeExpandedImage = useCallback(() => setPrimary(null), []);
  const setExpandedImage = useCallback((next: ExpandedImagePreview | null) => {
    // The conversation beside the viewer can own the editor itself. Replacing
    // its keyed dialog would destroy the draft before a lightbox can open.
    if (next && useViewerOverlayStore.getState().slot?.querySelector?.("[data-unsaved-video]")) {
      setIncoming(next);
      return;
    }
    setIncoming(null);
    setPrimary(next);
  }, []);
  const dialogs = (
    <>
      {expandedImage && (
        <ExpandedImageDialog
          key={expandedImageKey(expandedImage)}
          preview={expandedImage}
          onClose={closeExpandedImage}
          threadRef={threadRef}
        />
      )}
      {incoming && (
        <ExpandedImageDialog
          key={`incoming:${expandedImageKey(incoming)}`}
          preview={incoming}
          onClose={closeIncoming}
        />
      )}
    </>
  );
  return { expandedImage, setExpandedImage, closeExpandedImage, dialogs };
}
