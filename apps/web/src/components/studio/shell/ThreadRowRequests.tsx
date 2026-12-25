import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import type { AttentionReason, ProjectAction } from "@specweave-studio/shared/projectAttention";

import { attentionActionWord } from "../../../studio/shellModel";

/** Under a thread's row: what its subagents ask the person, each opening where it is answered. */
export function ThreadRowRequests(props: {
  requests: readonly ProjectAction[];
  onOpen: (id: ThreadId, environmentId: EnvironmentId, reason: AttentionReason) => void;
}) {
  const { requests } = props;
  if (!requests.length) return null;
  return (
    <details className="w-full px-4 pb-2 text-xs" data-attention-requests>
      <summary className="cursor-pointer">
        {requests.length} {requests.length === 1 ? "request" : "requests"} from subagents
      </summary>
      <ul>
        {requests.map((request) => (
          <li key={request.key}>
            <button
              type="button"
              className="py-1 text-left underline"
              data-request-id={request.requestId}
              onClick={() =>
                props.onOpen(
                  request.threadId as ThreadId,
                  request.environmentId as EnvironmentId,
                  request.reason,
                )
              }
            >
              {attentionActionWord(request.reason)} · {request.title || "Subagent"}. Open{" "}
              {request.reason === "message" ? "message" : "request"}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
