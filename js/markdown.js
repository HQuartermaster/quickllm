/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    markdown.js
    Configures the bundled Markdown, LaTeX, and code renderers.
*/

import { DOMPurify, hljs, katex, MarkdownIt } from "../vendor/markdown-runtime.js";

const MARKDOWN = new MarkdownIt({
  html: false,
  breaks: true,
  highlight(code, language) {
    if (!language || !hljs.getLanguage(language)) return "";
    const highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    return '<pre><code class="hljs">' + highlighted + "</code></pre>";
  },
}).use(katex, {
  delimiters: "all", mathFence: true, trust: false, throwOnError: false, maxSize: 20, maxExpand: 1000,
});

const FILE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|svg|pdf|txt|md|csv|tsv|json|ya?ml|xml|html?|css|js|ts|py|zip|gz|7z|docx?|xlsx?|pptx?|mp[34]|webm|wav)$/i;
const RASTER_TYPES = { png: "png", jpeg: "jpeg", jpg: "jpeg", gif: "gif", webp: "webp", avif: "avif" };
const INLINE_IMAGE = /^data:image\/(png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i;

function workspacePath(value) {
  try {
    const path = decodeURIComponent(value).replace(/^\.\//, "");
    if (!path || path.startsWith("/") || /[\\:\x00-\x1f]/.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === "..")) return;
    return path;
  } catch {
    return undefined;
  }
}

function makeAction(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "attachment-action";
  button.textContent = label;
  button.onclick = action;
  return button;
}

export function saveFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function filenameFromUrl(url, fallback) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "") || fallback;
  } catch {
    return fallback;
  }
}

function webUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url;
  } catch {
    return undefined;
  }
}

function downloadLink(url, name, notify) {
  return makeAction("Download", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error();
      saveFile(await response.blob(), name);
    } catch {
      notify?.("Couldn't download this link directly. Open it to save the file.");
    } finally {
      button.disabled = false;
    }
  });
}

function viewFile(name, content, image_url) {
  const dialog = document.getElementById("attachment_view");
  document.getElementById("attachment_title").textContent = name;
  const image = document.getElementById("attachment_image");
  const body = document.getElementById("attachment_content");
  image.hidden = !image_url;
  if (image_url) {
    image.src = image_url;
    image.alt = name;
  } else image.removeAttribute("src");
  body.hidden = Boolean(image_url);
  body.textContent = image_url ? "" : content;
  dialog.showModal();
}

export function showImage(image, url, name, notify) {
  image.src = url;
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  const attachment = document.createElement("span");
  attachment.className = "image-attachment";
  const open = document.createElement("a");
  open.href = url;
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  open.textContent = "Open image";
  const original = image.closest("a") ?? image;
  original.replaceWith(attachment);
  attachment.append(image);
  if (!INLINE_IMAGE.test(url)) attachment.append(open);
  attachment.append(downloadLink(url, name, notify));
}

function localImage(content, filename) {
  const ext = filename.split(".").pop().toLowerCase();
  const type = Object.hasOwn(RASTER_TYPES, ext) ? RASTER_TYPES[ext] : undefined;
  const url = content.startsWith("data:") || !type ? content : "data:image/" + type + ";base64," + content.trim();
  return INLINE_IMAGE.test(url) ? url : undefined;
}

function showWorkspaceFile(node, path, content, notify) {
  const filename = path.split("/").pop();
  const image_url = localImage(content, filename);
  if (image_url && node.matches("img")) {
    showImage(node, image_url, filename, notify);
    return;
  }
  if (node.matches("img")) {
    node.replaceWith(document.createTextNode(node.alt || filename));
    return;
  }
  const wrapper = document.createElement("span");
  wrapper.className = "file-attachment";
  const label = node.textContent.trim() || filename;
  wrapper.append(makeAction(label, () => viewFile(filename, content, image_url)));
  wrapper.append(image_url ? downloadLink(image_url, filename, notify) :
    makeAction("Download", () => saveFile(new Blob([content], { type: "application/octet-stream" }), filename)));
  node.replaceWith(wrapper);
}

/*
    renderMarkdown: Render messages using Markdown-it and sanitize the generated markup.
*/
export function renderMarkdown(container, source, files = {}, notify) {
  const template = document.createElement("template");
  template.innerHTML = MARKDOWN.render(source);
  for (const node of template.content.querySelectorAll("a[href], img[src]")) {
    const attr = node.matches("img") ? "src" : "href";
    const value = node.getAttribute(attr);
    const explicit = value.startsWith("workspace:");
    const path = workspacePath(explicit ? value.slice(10) : value);
    if (path && Object.hasOwn(files, path)) {
      node.dataset.workspaceFile = path;
      node.removeAttribute(attr);
    } else if (explicit || (attr === "src" && webUrl(value)?.protocol !== "https:" && !INLINE_IMAGE.test(value))) {
      node.replaceWith(document.createTextNode(node.matches("img") ? node.alt : node.textContent));
    }
  }
  const result = DOMPurify.sanitize(template.content, { RETURN_DOM_FRAGMENT: true });
  for (const node of result.querySelectorAll("[data-workspace-file]")) {
    const path = node.dataset.workspaceFile;
    if (Object.hasOwn(files, path) && typeof files[path] === "string") showWorkspaceFile(node, path, files[path], notify);
    else node.replaceWith(document.createTextNode(node.textContent || node.alt || path));
  }
  for (const image of result.querySelectorAll("img[src]")) {
    if (image.closest(".image-attachment")) continue;
    const url = image.getAttribute("src");
    const type = url.match(INLINE_IMAGE)?.[1];
    showImage(image, url, type ? "image." + type : filenameFromUrl(url, "image"), notify);
  }
  for (const link of result.querySelectorAll("a[href]")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const url = webUrl(link.getAttribute("href"));
    if (!link.closest(".image-attachment") && url && FILE_EXTENSIONS.test(url.pathname)) {
      link.after(downloadLink(url.href, filenameFromUrl(url.href, "attachment"), notify));
    }
  }
  container.replaceChildren(result);
}
