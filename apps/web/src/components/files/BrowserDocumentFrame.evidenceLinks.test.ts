// @vitest-environment jsdom
import { injectHtmlRenderBootstrap } from "@specweave-studio/shared/htmlRender";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

// The page's half of evidence links: the script every framed page gets. The
// client's half is in BrowserDocumentFrame.bridge.test.tsx.
const postMessage = vi.fn();
const listeners = new Map<string, (event: unknown) => void>();

const settle = () => vi.advanceTimersByTimeAsync(1);
const link = (id: string) => document.getElementById(id) as HTMLAnchorElement;

/** jsdom cannot make a trusted event, so the page's own listener gets one directly. */
function trustedClick(target: Element) {
  listeners.get("click")!({
    type: "click",
    isTrusted: true,
    composedPath: () => [target],
    preventDefault: () => {},
  });
}

beforeAll(() => {
  vi.useFakeTimers();
  const script = /<script>([\s\S]*?)<\/script>/.exec(injectHtmlRenderBootstrap("<p>x</p>"))![1]!;
  const framedWindow = {
    parent: { postMessage },
    addEventListener: (type: string, listener: (event: unknown) => void, capture?: boolean) => {
      listeners.set(type, listener);
      window.addEventListener(type, listener, capture);
    },
  };
  new Function("window", script)(framedWindow);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("evidence links inside a framed page", () => {
  it("offers local files only, never a network share or another host's file", async () => {
    document.body.innerHTML = String.raw`
      <a id="local" href="/Users/someone/proof.png">Proof</a>
      <a id="localhost" href="file://localhost/Users/someone/proof.png">Proof</a>
      <a id="unc" href="\\server\share\proof.png">Proof</a>
      <a id="slashes" href="//server/share/proof.png">Proof</a>
      <a id="remote" href="file://server/share/proof.png">Proof</a>`;
    await settle();
    const decorated = [...document.querySelectorAll("a[data-studio-evidence]")].map((a) => a.id);
    expect(decorated).toEqual(["local", "localhost"]);
  });

  it("shows and opens the path the link has now, and only for a person's click", async () => {
    document.body.innerHTML = `<a id="proof" href="/Users/someone/old.png">Proof</a>`;
    await settle();
    const chip = link("proof").parentElement!;
    const shownPath = () => chip.querySelector(".studio-evidence-path")!.textContent;
    expect(shownPath()).toBe("/Users/someone/old.png");

    link("proof").setAttribute("href", "/Users/someone/new.log");
    await settle();
    expect(shownPath()).toBe("/Users/someone/new.log");
    expect(chip.querySelector("button")!.getAttribute("aria-label")).toBe(
      "Copy path /Users/someone/new.log",
    );

    link("proof").click();
    expect(postMessage).not.toHaveBeenCalled();

    // Changed in the same task as the click, before the page is scanned again.
    link("proof").setAttribute("href", "/Users/someone/latest.log#L12");
    trustedClick(link("proof"));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        jsonrpc: "2.0",
        id: expect.any(String),
        method: "specwithcode/open-file",
        params: { path: "/Users/someone/latest.log", line: 12 },
      },
      "*",
    );
  });
});
