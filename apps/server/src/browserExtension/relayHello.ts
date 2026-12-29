/** The first message of a Persi browser extension: which Chrome profile it is and its pairing token. */

/** The name a profile gets when its extension sent none. "Chrome" was the old default. */
export const UNNAMED_PROFILE = "Unnamed profile";
const MAX_HELLO_AGENT_TABS = 200;

export interface RelayHello {
  readonly jarvisGuide: boolean;
  readonly protocol: number;
  readonly token: string;
  readonly label: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  /** One id per Chrome profile install (1.0.3+); empty from older versions. */
  readonly instanceId: string;
  /** Random nonce from chrome.storage.session (1.0.8+); changes when Chrome restarts. */
  readonly sessionId: string;
  /** Agent tab ids the extension still holds in its Persi group (1.0.8+). */
  readonly agentTabs: ReadonlyArray<number> | null;
  readonly userAgent: string;
}

/** "Chrome 141" from a user agent; Edge and Brave report their own names. */
export function browserFromUserAgent(userAgent: string): string {
  const edge = /Edg\/(\d+)/.exec(userAgent);
  if (edge) return `Edge ${edge[1]}`;
  const chrome = /(?:HeadlessChrome|Chrome)\/(\d+)/.exec(userAgent);
  if (chrome) return `Chrome ${chrome[1]}`;
  return "Chromium";
}

/** Parse and bound the extension's first frame; null when it is not a hello. */
export function parseHello(text: string): RelayHello | null {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof message !== "object" || message === null) return null;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== "hello" || typeof params !== "object" || params === null) return null;
  const p = params as Record<string, unknown>;
  const str = (value: unknown, max: number) =>
    typeof value === "string" ? value.trim().slice(0, max) : "";
  const agentTabs = Array.isArray(p.agentTabs)
    ? p.agentTabs
        .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)
        .slice(0, MAX_HELLO_AGENT_TABS)
    : null;
  return {
    protocol: typeof p.protocol === "number" ? p.protocol : 0,
    token: typeof p.token === "string" ? p.token : "",
    // Extensions from 1.0.7 never pair without a name; this only covers a missing one.
    label: str(p.label, 60) || UNNAMED_PROFILE,
    extensionVersion: str(p.extensionVersion, 20) || "unknown",
    jarvisGuide: p.jarvisGuide === true,
    extensionId: str(p.extensionId, 64),
    instanceId: str(p.instanceId, 64),
    sessionId: str(p.sessionId, 64),
    agentTabs,
    userAgent: str(p.userAgent, 400),
  };
}
