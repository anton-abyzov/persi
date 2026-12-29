/**
 * Runs first in a page whose scripts are on, when its bundle holds other files.
 * The server marks what the page's HTML and CSS load. Elements a script makes
 * later need the same: ask for the file with CORS, or, where a browser offers no
 * way to ask (a CSS image, a poster), fetch it and use a blob URL. It adds no
 * access: without it the browser blocks those files, and the policy is the same.
 */
export const pageScript = `(() => {
const at = location.href.indexOf("/f/");
if (at < 0) return;
const own = location.href.slice(0, at + 3), get = fetch.bind(window), blobs = new Map();
const kinds = "img,video,audio,script,link,image";
const mark = (e) => {
  if (e.hasAttribute("crossorigin") || /^(?:data|blob):/i.test(e.getAttribute("src") ?? "")) return;
  e.setAttribute("crossorigin", "anonymous");
  if (e instanceof HTMLMediaElement && (e.hasAttribute("src") || e.querySelector("source"))) e.load();
};
for (const [type, name] of [[HTMLImageElement, "src"], [HTMLImageElement, "srcset"], [HTMLMediaElement, "src"], [HTMLScriptElement, "src"], [HTMLLinkElement, "href"]]) {
  const old = Object.getOwnPropertyDescriptor(type.prototype, name);
  Object.defineProperty(type.prototype, name, { ...old, set(value) {
    if (!this.hasAttribute("crossorigin")) this.setAttribute("crossorigin", "anonymous");
    old.set.call(this, value);
  } });
}
const setAttribute = Element.prototype.setAttribute;
Element.prototype.setAttribute = function (name, value) {
  if (/^(?:src|srcset|href)$/i.test(name) && this.matches(kinds) && !this.hasAttribute("crossorigin"))
    setAttribute.call(this, "crossorigin", "anonymous");
  return setAttribute.call(this, name, value);
};
const blob = (ref) => {
  let url;
  try { url = new URL(ref, document.baseURI).href; } catch { return null; }
  if (!url.startsWith(own)) return null;
  if (!blobs.has(url)) blobs.set(url, get(url).then((r) => (r.ok ? r.blob() : null)).then((b) => b && URL.createObjectURL(b)).catch(() => null));
  return blobs.get(url);
};
const css = async (read, write) => {
  const text = read(), found = new Map();
  for (const [whole, , ref] of text.matchAll(/url\\(\\s*(["']?)(.*?)\\1\\s*\\)/g)) {
    const made = !/^(?:data|blob):/i.test(ref) && (await blob(ref));
    if (made) found.set(whole, 'url("' + made + '")');
  }
  if (!found.size || read() !== text) return;
  let next = text;
  for (const [whole, made] of found) next = next.split(whole).join(made);
  write(next);
};
const poster = async (e) => {
  const ref = e.getAttribute("poster");
  const made = ref && !/^(?:data|blob):/i.test(ref) && (await blob(ref));
  if (made && e.getAttribute("poster") === ref) e.setAttribute("poster", made);
};
const look = (e) => {
  if (e.matches(kinds)) mark(e);
  if (e.matches("video[poster]")) void poster(e);
  if (e.matches("style")) void css(() => e.textContent, (v) => { e.textContent = v; });
  if (e.hasAttribute("style")) void css(() => e.getAttribute("style") ?? "", (v) => e.setAttribute("style", v));
};
const watch = (root) => new MutationObserver((list) => {
  for (const { type, target, addedNodes } of list) {
    if (type === "attributes") look(target);
    for (const node of addedNodes) {
      if (node instanceof Element) for (const e of [node, ...node.querySelectorAll(kinds + ",style,[style]")]) look(e);
      else if (target instanceof Element && target.matches("style")) look(target);
    }
  }
}).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "poster"] });
watch(document);
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) {
  const root = attachShadow.call(this, init);
  watch(root);
  return root;
};
})();`;
