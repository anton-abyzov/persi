import { useEffect, useRef } from "react";

/**
 * 2034: Persi Jarvis is starting on this machine, so the app asks every view of another machine
 * to end. The view closes as its own Close would: unmounting ends the session with the default
 * End, which locks a Mac the view unlocked again, and sends the view's last numbers. An ask names
 * its views and runs out, so one that arrives late never closes a view opened since.
 */
export function useEndViewsAsked(token: string, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const subscribe = window.desktopBridge?.screenShare?.onEndViews;
    if (subscribe === undefined) return;
    return subscribe(({ tokens, before }) => {
      if (tokens.includes(token) && Date.now() < before) closeRef.current();
    });
  }, [token]);
}
