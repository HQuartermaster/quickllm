/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    tools.js
    Simulated chat filesystem and the parent side of Python isolation.
*/

import { readOne, updateDirectory } from "./storage.js";

const MAX_FILES = 250;
const MAX_FILE_SIZE = 128_000;
const PYODIDE_BASE = "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/";
const PYODIDE_FILES = ["pyodide.js", "pyodide.asm.js", "pyodide.asm.wasm", "pyodide-lock.json", "python_stdlib.zip"];
let python_assets;

function normalizePath(value) {
  if (typeof value !== "string" || value.length > 240 || /[\x00-\x1f:*?"<>|\\]/.test(value)) {
    throw new Error("Enter a valid virtual path.");
  }
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) throw new Error("Paths must stay inside this chat directory.");
  return parts.join("/");
}

/*
    runShell: Execute one supported filesystem operation for the current chat.

    Entries with null contents represent directories. Paths never reach the host filesystem.
*/
export async function runShell(chat_id, args, signal) {
  signal.throwIfAborted();
  return updateDirectory(chat_id, (entries) => {
    signal.throwIfAborted();
    return applyShellCommand(entries, args);
  });
}

function applyShellCommand(entries, args) {
  const { command, path, content } = args;
  const target = normalizePath(path);
  const prefix = target ? target + "/" : "";
  if (command === "ls") {
    if (target && entries.get(target) !== null) throw new Error("Directory not found: " + target);
    const result = [...entries.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map((key) => key.slice(prefix.length) + (entries.get(key) === null ? "/" : "")).sort().join("\n") || "(empty)";
    return { result, changed: false };
  }
  if (command === "cat") {
    if (typeof entries.get(target) !== "string") throw new Error("File not found: " + target);
    return { result: entries.get(target).slice(0, 12_000), changed: false };
  }
  if (!target) throw new Error("Choose a file or directory inside the chat directory.");
  const slash = target.lastIndexOf("/");
  if (slash >= 0 && entries.get(target.slice(0, slash)) !== null) throw new Error("Parent directory does not exist.");
  if (command === "mkdir") {
    if (entries.has(target)) throw new Error("Path already exists: " + target);
    entries.set(target, null);
  } else if (command === "rm") {
    if (!entries.has(target)) throw new Error("Path not found: " + target);
    if ([...entries.keys()].some((key) => key.startsWith(prefix))) throw new Error("Directory is not empty.");
    entries.delete(target);
  } else if (command === "write" || command === "append") {
    if (entries.get(target) === null || typeof content !== "string") throw new Error("Choose a file path and supply text.");
    const next = (command === "append" ? entries.get(target) ?? "" : "") + content;
    if (next.length > MAX_FILE_SIZE) throw new Error("File exceeds the prototype file size limit.");
    entries.set(target, next);
  } else throw new Error("Unknown shell command: " + command);
  if (entries.size > MAX_FILES) throw new Error("The chat directory is full.");
  return { result: command + ": " + target, changed: true };
}

async function loadAsset(url) {
  const cache = await caches.open("quickllm-python-v1");
  const hit = await cache.match(url);
  if (hit) return hit;
  const response = await fetch(url);
  if (!response.ok) throw new Error("Python runtime asset returned HTTP " + response.status + ".");
  await cache.put(url, response.clone());
  return response;
}

function getPythonAssets() {
  python_assets ??= Promise.all([
    loadAsset(new URL("./python-worker.js", import.meta.url)).then((response) => response.text()),
    Promise.all(PYODIDE_FILES.map(async (name) => [name, await (await loadAsset(PYODIDE_BASE + name)).blob()])),
  ]).catch((error) => {
    python_assets = undefined;
    throw error;
  });
  return python_assets;
}

/*
    runPythonTool: Run one script inside a disposable worker on an opaque origin.

    The parent provides only code, runtime assets, and a snapshot of this chat's files.
*/
export async function runPythonTool(chat_id, code, signal) {
  if (typeof code !== "string" || code.length > 30_000) throw new Error("Python code exceeds the input limit.");
  signal.throwIfAborted();
  const [directory, [worker_source, assets]] = await Promise.all([
    readOne("directories", chat_id), getPythonAssets(),
  ]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.src = new URL("../python.html", import.meta.url);
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(reject, new Error("Python exceeded the 20-second runtime limit.")), 20_000);

    function finish(callback, value) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      channel.port1.close();
      frame.remove();
      callback(value);
    }

    function cancel() {
      finish(reject, signal.reason);
    }

    signal.addEventListener("abort", cancel, { once: true });
    channel.port1.onmessage = ({ data }) => {
      if (typeof data?.result === "string") finish(resolve, data.result.slice(0, 12_000));
      else finish(reject, new Error(String(data?.error ?? "Python worker failed.").slice(0, 12_000)));
    };
    frame.onload = () => frame.contentWindow.postMessage({
      worker_source, assets, code, files: Object.entries(directory?.entries ?? {}),
    }, "*", [channel.port2]);
    document.body.append(frame);
  });
}
