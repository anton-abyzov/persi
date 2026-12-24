/**
 * What the windows program does with the service's words (2018): it draws the
 * prompt and the banner it is told to and passes clicks back. It decides
 * nothing. When the connection ends its windows go and it quits; the session
 * agent starts another when one is needed.
 */
import type { ScreenShareWindowHandlers, ScreenShareWindows } from "../ScreenShareWindows.ts";
import { connectDesktop, type DesktopStream } from "./desktopConnection.ts";
import { parseToWindows } from "./desktopSocket.ts";

export type ProgramWindows = Pick<
  ScreenShareWindows,
  "showPrompt" | "hidePrompt" | "showBanner" | "hideBanner" | "whenReady" | "dispose"
>;

/** Returns what ends the program from this side. `quit` is called once, after the windows are gone. */
export const runWindowsProgram = (input: {
  readonly stream: DesktopStream;
  readonly windows: (handlers: ScreenShareWindowHandlers) => ProgramWindows;
  readonly quit: () => void;
}): (() => void) => {
  /** The banner the service waits for or counts on. A lost one is never ready again. */
  let banner: number | undefined;
  let over = false;
  const lost = () => {
    if (banner === undefined) return;
    connection.send({ t: "banner_lost", id: banner });
    banner = undefined;
  };
  const windows = input.windows({
    answer: (sid, answer, unlock) => connection.send({ t: "answer", sid, answer, unlock }),
    stop: () => connection.send({ t: "stop" }),
    bannerLost: lost,
  });
  const finish = () => {
    if (over) return;
    over = true;
    banner = undefined;
    connection.close();
    windows.dispose();
    input.quit();
  };
  const connection = connectDesktop("windows", input.stream, {
    message: (value) => {
      const message = parseToWindows(value);
      if (message === null) return finish();
      switch (message.t) {
        case "prompt":
          return windows.showPrompt(message.view);
        case "prompt_gone":
          return windows.hidePrompt();
        case "banner": {
          const { id } = message;
          banner = id;
          if (!windows.showBanner(message.view, message.displays)) return lost();
          void windows.whenReady().then((ready) => {
            // Only for the banner last asked for: the wait for a replaced one ends with it.
            if (ready && banner === id) connection.send({ t: "banner_ready", id });
          });
          return;
        }
        case "banner_gone":
          banner = undefined;
          return windows.hideBanner();
      }
    },
    closed: finish,
  });
  return finish;
};
