import { ScissorsIcon } from "lucide-react";
import { useAssetUrlState } from "../../assets/assetUrls";
import { useTx } from "../../i18n";
import { Button } from "../ui/button";
import type { MediaActionSource } from "./MediaActions";
import { editableVideo, editVideo } from "./protectVideoSession";

/** "Edit video" in a viewer's header, once the file the viewer shows can be read. */
export function EditVideoButton(
  props: Required<Pick<MediaActionSource, "asset" | "name" | "reference">>,
) {
  const tx = useTx();
  const url = useAssetUrlState(props.asset.environmentId, props.asset.resource);
  const video = editableVideo({ kind: "video", src: null, ...props });
  if (video === null || url._tag !== "Success") return null;
  return (
    <Button type="button" size="xs" variant="outline" onClick={() => editVideo(video)}>
      <ScissorsIcon aria-hidden />
      {/* A phone's header has room for the icon alone. */}
      <span className="max-[30rem]:sr-only">{tx("Edit video")}</span>
    </Button>
  );
}
