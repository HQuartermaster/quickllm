/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    tools.js
    Simulated chat filesystem and the parent side of Python isolation.
*/

import { readOne, updateDirectory } from "./storage.js";

const MAX_FILES = 250;
const MAX_FILE_SIZE = 128_000;
const PYTHON_OUTPUT_LIMITS = { count: 20, bytes: 10 * 1024 * 1024 };
const PYODIDE_BASE = new URL("../vendor/pyodide/0.27.7/", import.meta.url);
const PYODIDE_FILES = ["pyodide.js", "pyodide.asm.js", "pyodide.asm.wasm", "python_stdlib.zip"];
const PYODIDE_PACKAGES = ["numpy", "matplotlib", "pandas"];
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
    return { result: { text: result }, changed: false };
  }
  if (command === "cat") {
    if (typeof entries.get(target) !== "string") throw new Error("File not found: " + target);
    return { result: { text: entries.get(target).slice(0, 12_000) }, changed: false };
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
  const result = { text: command + ": " + target };
  if (command === "write" || command === "append") result.file = { path: target, blob: new Blob([entries.get(target)]) };
  if (command === "rm") result.removed_file = target;
  return { result, changed: true };
}

async function fetchPythonAsset(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("Python runtime asset returned HTTP " + response.status + ".");
  return response;
}

async function loadPythonAssets() {
  const [worker_source, bridge, lockfile] = await Promise.all([
    fetchPythonAsset(new URL("./python-worker.js", import.meta.url), { cache: "no-cache" }).then((response) => response.text()),
    fetchPythonAsset(new URL("../python.html", import.meta.url), { cache: "no-cache" }).then((response) => response.text()),
    fetchPythonAsset(new URL("pyodide-lock.json", PYODIDE_BASE)),
  ]);
  const { packages } = await lockfile.clone().json();
  // Follow the pinned distribution's dependencies before entering the isolated worker.
  const required = new Set(PYODIDE_PACKAGES);
  const files = new Set(PYODIDE_FILES);
  for (const name of required) {
    const entry = packages?.[name];
    if (!entry) throw new Error("Python package is absent from the Pyodide lockfile: " + name);
    files.add(entry.file_name);
    for (const dependency of entry.depends) required.add(dependency);
  }
  const assets = await Promise.all([
    lockfile.blob().then((blob) => ["pyodide-lock.json", blob]),
    ...Array.from(files, async (name) => [name, await (await fetchPythonAsset(new URL(name, PYODIDE_BASE))).blob()]),
  ]);
  return { worker_source, bridge, assets };
}

function getPythonAssets() {
  python_assets ??= loadPythonAssets().catch((error) => {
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
  const [directory, { worker_source, bridge, assets }] = await Promise.all([
    readOne("directories", chat_id), getPythonAssets(),
  ]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-scripts");
    // Fetch the bridge through the app cache before creating the opaque frame.
    frame.srcdoc = bridge;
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
      if (typeof data?.result === "string") {
        const plots = Array.isArray(data.plots) ? data.plots.slice(0, 3).filter((plot) =>
          typeof plot === "string" && plot.length <= 699_052 && /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(plot)) : [];
        const files = [];
        let bytes = 0;
        for (const file of Array.isArray(data.output_files) ? data.output_files.slice(0, PYTHON_OUTPUT_LIMITS.count) : []) {
          if (!(file?.blob instanceof Blob) || bytes + file.blob.size > PYTHON_OUTPUT_LIMITS.bytes) continue;
          try {
            if (!file.path || normalizePath(file.path) !== file.path) continue;
          } catch {
            continue;
          }
          files.push({ path: file.path, blob: file.blob });
          bytes += file.blob.size;
        }
        finish(resolve, { result: data.result.slice(0, 12_000), plots, files });
      } else finish(reject, new Error(String(data?.error ?? "Python worker failed.").slice(0, 12_000)));
    };
    frame.onload = () => frame.contentWindow.postMessage({
      worker_source, assets, packages: PYODIDE_PACKAGES, code, files: Object.entries(directory?.entries ?? {}),
      output_limits: PYTHON_OUTPUT_LIMITS,
    }, "*", [channel.port2]);
    document.body.append(frame);
  });
}
