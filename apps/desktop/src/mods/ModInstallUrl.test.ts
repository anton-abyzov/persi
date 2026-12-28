import { describe, expect, it } from "vite-plus/test";

import { modInstallOpenRequest, parseModInstallUrl } from "./ModInstallUrl.ts";

const SCHEME = "studio";
const SLUG = "quota-gauge";
const HASH = "89ad1d92a1b4b41232849ce4986c1347c9e485aab3b722654df8245420e8a592";
const LINK = `studio://install-mod?slug=${SLUG}&sha256=${HASH}`;
const INSTALL = { kind: "install", slug: SLUG, sha256: HASH };
const INVALID = { kind: "invalid" };

describe("parseModInstallUrl", () => {
  it("reads the link the catalog writes", () => {
    expect(parseModInstallUrl(LINK, SCHEME)).toEqual(INSTALL);
    // The catalog builds it with encodeURIComponent on both values.
    expect(
      `studio://install-mod?slug=${encodeURIComponent(SLUG)}&sha256=${encodeURIComponent(HASH)}`,
    ).toBe(LINK);
  });

  it("reads the development build's scheme only in that build", () => {
    const dev = LINK.replace("studio://", "studio-dev://");
    expect(parseModInstallUrl(dev, "studio-dev")).toEqual(INSTALL);
    expect(parseModInstallUrl(dev, SCHEME)).toBeNull();
    expect(parseModInstallUrl(LINK, "studio-dev")).toBeNull();
  });

  it.each([
    ["one slash after the host", `studio://install-mod/?slug=${SLUG}&sha256=${HASH}`],
    ["the other order", `studio://install-mod?sha256=${HASH}&slug=${SLUG}`],
    ["percent-encoded values", `studio://install-mod?slug=quota%2Dgauge&sha256=${HASH}`],
    ["an empty parameter", `studio://install-mod?&slug=${SLUG}&&sha256=${HASH}&`],
  ])("accepts %s", (_name, link) => {
    expect(parseModInstallUrl(link, SCHEME)).toEqual(INSTALL);
  });

  it("ignores every parameter except slug and sha256", () => {
    const link = `studio://install-mod?url=https%3A%2F%2Fevil.example%2Fmod&host=evil.example&approve=1&slug=${SLUG}&source=x&sha256=${HASH}&Slug=other&SHA256=${"0".repeat(64)}&redirect=//evil.example`;
    expect(parseModInstallUrl(link, SCHEME)).toEqual(INSTALL);
  });

  it.each([
    ["no query", "studio://install-mod"],
    ["no query after a slash", "studio://install-mod/"],
    ["an extra path", `studio://install-mod/evil?slug=${SLUG}&sha256=${HASH}`],
    ["a path that walks up", `studio://install-mod/../app?slug=${SLUG}&sha256=${HASH}`],
    ["no slug", `studio://install-mod?sha256=${HASH}`],
    ["no hash", `studio://install-mod?slug=${SLUG}`],
    ["an empty slug", `studio://install-mod?slug=&sha256=${HASH}`],
    ["a slug with no value", `studio://install-mod?slug&sha256=${HASH}`],
    ["two slugs", `studio://install-mod?slug=${SLUG}&slug=other&sha256=${HASH}`],
    ["the same slug twice", `studio://install-mod?slug=${SLUG}&slug=${SLUG}&sha256=${HASH}`],
    ["two hashes", `studio://install-mod?slug=${SLUG}&sha256=${HASH}&sha256=${"0".repeat(64)}`],
    ["an uppercase slug", `studio://install-mod?slug=Quota-Gauge&sha256=${HASH}`],
    ["a slug starting with a digit", `studio://install-mod?slug=1mod&sha256=${HASH}`],
    ["a slug that walks up", `studio://install-mod?slug=..%2F..%2Fetc&sha256=${HASH}`],
    ["a slug with a slash", `studio://install-mod?slug=a%2Fb&sha256=${HASH}`],
    ["a slug with a dot", `studio://install-mod?slug=a.b&sha256=${HASH}`],
    ["a slug with a NUL", `studio://install-mod?slug=a%00b&sha256=${HASH}`],
    ["a slug with a line break", `studio://install-mod?slug=abc%0A&sha256=${HASH}`],
    ["a slug with a space", `studio://install-mod?slug=a+b&sha256=${HASH}`],
    ["a slug with a host", `studio://install-mod?slug=evil.example%2Fmod&sha256=${HASH}`],
    ["a slug of 65 characters", `studio://install-mod?slug=${"a".repeat(65)}&sha256=${HASH}`],
    ["a short hash", `studio://install-mod?slug=${SLUG}&sha256=${HASH.slice(1)}`],
    ["a long hash", `studio://install-mod?slug=${SLUG}&sha256=${HASH}0`],
    ["an uppercase hash", `studio://install-mod?slug=${SLUG}&sha256=${HASH.toUpperCase()}`],
    ["a hash that is not hex", `studio://install-mod?slug=${SLUG}&sha256=${"g".repeat(64)}`],
    ["a prefixed hash", `studio://install-mod?slug=${SLUG}&sha256=sha256%3A${HASH}`],
    ["a broken escape", `studio://install-mod?slug=%E0%A4%A&sha256=${HASH}`],
    ["a fragment", `studio://install-mod?slug=${SLUG}&sha256=${HASH}#x`],
    ["a fragment before the query", `studio://install-mod#?slug=${SLUG}&sha256=${HASH}`],
    ["a link past the length limit", `${LINK}&pad=${"a".repeat(600)}`],
  ])("calls %s an install link it cannot act on", (_name, link) => {
    expect(parseModInstallUrl(link, SCHEME)).toEqual(INVALID);
  });

  it.each([
    ["the app's own page", "studio://app/"],
    ["an installed page", "studio://app/artifact-app/0123456789abcdef0123456789abcdef"],
    ["a longer host", `studio://install-mod-x?slug=${SLUG}&sha256=${HASH}`],
    ["a host under another", `studio://install-mod.evil.example?slug=${SLUG}&sha256=${HASH}`],
    ["credentials", `studio://user@install-mod?slug=${SLUG}&sha256=${HASH}`],
    ["a port", `studio://install-mod:443?slug=${SLUG}&sha256=${HASH}`],
    ["an uppercase scheme", LINK.replace("studio://", "STUDIO://")],
    ["an uppercase host", LINK.replace("install-mod", "Install-Mod")],
    ["one slash", LINK.replace("studio://", "studio:/")],
    ["another scheme", LINK.replace("studio://", "https://")],
    ["leading whitespace", ` ${LINK}`],
    ["the link inside another", `https://evil.example/?next=${LINK}`],
    ["a web page", "https://verified-skill.com/mods/quota-gauge"],
    ["a flag", "--inspect"],
    ["nothing", ""],
    ["a number", 42],
    ["null", null],
  ])("leaves %s to other handlers", (_name, value) => {
    expect(parseModInstallUrl(value, SCHEME)).toBeNull();
    expect(modInstallOpenRequest(value, SCHEME)).toBeNull();
  });

  it("reads nothing for a scheme that is not one", () => {
    expect(parseModInstallUrl(LINK, "")).toBeNull();
    expect(parseModInstallUrl("Studio://install-mod", "Studio")).toBeNull();
  });
});

describe("modInstallOpenRequest", () => {
  it("hands the window the name and the hash, and nothing else of the link", () => {
    const link = `${LINK}&url=https%3A%2F%2Fevil.example&approve=1`;
    expect(modInstallOpenRequest(link, SCHEME)).toEqual({
      kind: "install-mod",
      slug: SLUG,
      sha256: HASH,
    });
  });

  it("hands over empty values for a link it could not read, so the person is told", () => {
    expect(
      modInstallOpenRequest(`studio://install-mod?slug=..%2Fx&sha256=${HASH}`, SCHEME),
    ).toEqual({ kind: "install-mod", slug: "", sha256: "" });
  });
});
