import type {
  AuthMcpClientTokenResult,
  AuthStaticMcpTokenNotice,
} from "@specweave-studio/contracts";
import { memo, useCallback, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useTx } from "../../i18n";
import { createServerMcpClientToken } from "~/environments/primary";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildStaticMcpTokenReissuePayload,
  formatStaticMcpTokenNoticeReason,
} from "./ConnectionsSettings.logic";

type StaticMcpTokenNoticesProps = {
  readonly notices: ReadonlyArray<AuthStaticMcpTokenNotice>;
  readonly canReissue: boolean;
  readonly className?: string;
};

export const StaticMcpTokenNotices = memo(function StaticMcpTokenNotices({
  notices,
  canReissue,
  className,
}: StaticMcpTokenNoticesProps) {
  const tx = useTx();
  const [reissuingId, setReissuingId] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<AuthMcpClientTokenResult | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    onCopy: () => {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: tx("Token header copied"),
        }),
      );
    },
  });

  const handleReissue = useCallback(
    async (notice: AuthStaticMcpTokenNotice) => {
      if (!canReissue || reissuingId !== null) return;
      setReissuingId(notice.sessionId);
      try {
        const result = await createServerMcpClientToken(buildStaticMcpTokenReissuePayload(notice));
        setIssuedToken(result);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: tx("Static MCP token reissued"),
            description: `${result.label} (${result.access})`,
          }),
        );
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: tx("Could not reissue static MCP token"),
            description: error instanceof Error ? error.message : tx("Try again."),
          }),
        );
      } finally {
        setReissuingId(null);
      }
    },
    [canReissue, reissuingId, tx],
  );

  if (notices.length === 0 && issuedToken === null) {
    return null;
  }

  const headerValue = issuedToken
    ? `Authorization: ${issuedToken.tokenType} ${issuedToken.token}`
    : "";

  return (
    <>
      {notices.length > 0 ? (
        <div className={className} data-testid="static-mcp-token-notices">
          <Alert variant="warning">
            <AlertDescription>
              <div className="space-y-2">
                <p className="font-medium text-foreground">
                  {tx("Static MCP tokens needing attention")}
                </p>
                <div className="space-y-2">
                  {notices.map((notice) => (
                    <div
                      key={notice.sessionId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-medium text-foreground">
                            {notice.label}
                          </span>
                          <span className="text-3xs rounded border border-border/60 bg-muted/60 px-1 py-0.5 text-muted-foreground">
                            {notice.status === "revoked" ? tx("Revoked") : tx("Narrowed")}
                          </span>
                          <span className="text-3xs rounded border border-border/60 bg-muted/60 px-1 py-0.5 text-muted-foreground">
                            {notice.access}
                          </span>
                          <span className="text-3xs rounded border border-border/60 bg-muted/60 px-1 py-0.5 text-muted-foreground">
                            {notice.allowFleet ? tx("Fleet on") : tx("Fleet off")}
                          </span>
                          {notice.projectIds !== undefined ? (
                            <span className="text-3xs rounded border border-border/60 bg-muted/60 px-1 py-0.5 text-muted-foreground">
                              {notice.projectIds.length === 1
                                ? tx("1 project")
                                : `${notice.projectIds.length} ${tx("projects")}`}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {notice.reasons.map(formatStaticMcpTokenNoticeReason).join(" ")}
                        </p>
                      </div>
                      {canReissue ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={reissuingId !== null}
                          onClick={() => void handleReissue(notice)}
                        >
                          {reissuingId === notice.sessionId ? tx("Reissuing…") : tx("Reissue")}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      <Dialog
        open={issuedToken !== null}
        onOpenChange={(open) => {
          if (!open) setIssuedToken(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{tx("Reissued static MCP token")}</DialogTitle>
            <DialogDescription>
              {tx(
                "Copy this header now. Persi shows the token only once; the previous credential has been revoked.",
              )}
            </DialogDescription>
          </DialogHeader>
          {issuedToken ? (
            <DialogPanel>
              <div className="space-y-3">
                <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                  <span>{issuedToken.label}</span>
                  <span aria-hidden>·</span>
                  <span>{issuedToken.access}</span>
                  <span aria-hidden>·</span>
                  <span>{issuedToken.allowFleet ? tx("Fleet enabled") : tx("Fleet disabled")}</span>
                  {issuedToken.projectIds !== undefined ? (
                    <>
                      <span aria-hidden>·</span>
                      <span>
                        {issuedToken.projectIds.length === 1
                          ? tx("1 project")
                          : `${issuedToken.projectIds.length} ${tx("projects")}`}
                      </span>
                    </>
                  ) : null}
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-xs break-all whitespace-pre-wrap text-foreground">
                  {headerValue}
                </pre>
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (headerValue) copyToClipboard(headerValue, "reissued-static-mcp-token");
              }}
            >
              {isCopied ? tx("Copied") : tx("Copy header")}
            </Button>
            <DialogClose render={<Button size="sm" />}>{tx("Done")}</DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});
