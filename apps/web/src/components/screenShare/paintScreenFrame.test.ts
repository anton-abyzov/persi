import { afterEach, expect, it, vi } from "vite-plus/test";

import { paintScreenFrame } from "./ScreenViewer";

afterEach(() => vi.unstubAllGlobals());

it("does not paint a frame whose view ended while it was read (2034)", async () => {
  const bitmap = { close: vi.fn() };
  let read = (_: typeof bitmap) => {};
  vi.stubGlobal("createImageBitmap", () => new Promise((resolve) => (read = resolve)));
  const context = { drawImage: vi.fn() };
  const canvas = { width: 1, height: 1, getContext: () => context } as never;
  const header = { width: 20, height: 10 } as never;
  let owned = true;
  const paint = () => paintScreenFrame(canvas, header, new Uint8Array(1), () => owned);

  const shown = paint();
  read(bitmap);
  expect(await shown).toBe(true);
  expect(context.drawImage).toHaveBeenCalledOnce();

  const late = paint();
  owned = false;
  read(bitmap);
  expect(await late).toBe(false);
  expect(context.drawImage).toHaveBeenCalledOnce();
  expect(bitmap.close).toHaveBeenCalledTimes(2);
});
