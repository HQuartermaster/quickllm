/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    models.js
    Model downloads and the browser-native Kiln inference adapter.
*/

import { runShell, runPythonTool } from "./tools.js";

export const CONTEXT_LIMIT = 4096;
const WEIGHTS_CACHE = "quickllm-models-v1";
const IMPORTS_CACHE = "quickllm-model-catalog-v1";
const RUNTIME_CACHE = "quickllm-runtime-v1";
const KILN_URL = "https://erdemozkan.github.io/kiln/0.3.0/kiln-webgpu.js";
const HUB_URL = "https://huggingface.co";
const REPO_NAME = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/i;
const COMMIT = /^[a-f0-9]{40}$/i;
const GGUF_PATH = /^(?:[a-z0-9_][\w. -]*\/)*[a-z0-9_][\w. -]*\.gguf$/i;
const PREFERRED_QUANTS = ["Q4_K_M", "Q4_K_S", "Q4_K", "Q4_0", "Q4_1", "Q5_K_M", "Q5_K_S",
  "Q5_K", "Q5_0", "Q5_1", "Q6_K", "Q8_0", "F16", "BF16", "F32"];
const TOOL_INSTRUCTIONS = "For local coding tasks you may use the shell and python tools. The shell operates on this chat's virtual directory. Python runs locally with the current directory's files. Use tools only for the user's task and summarize what they did. Link to files you create with Markdown links such as [Report](workspace:report.md), using the actual chat-relative path.";
let engine;
let loaded_url;
let kiln;
let wasm;

/*
    loadModelCatalog: Validate the editable list before using it for downloads.
*/
export async function loadModelCatalog() {
  const response = await fetch(new URL("../models.json", import.meta.url), { cache: "no-cache" });
  if (!response.ok) throw new Error("Could not open models.json.");
  const catalog = await response.json();
  if (!Array.isArray(catalog?.models)) {
    throw new Error("models.json needs a models list.");
  }
  const ids = new Set();
  for (const model of catalog.models) {
    if (!model || typeof model.id !== "string" || !model.id || ids.has(model.id) ||
        typeof model.label !== "string" || !model.label.trim()) {
      throw new Error("Each model in models.json needs a unique id and a label.");
    }
    ids.add(model.id);
    if (typeof model.unavailable_reason === "string" && model.unavailable_reason.trim()) continue;
    if (!REPO_NAME.test(model.repo ?? "") || typeof model.file !== "string" ||
        !/^[a-z0-9][\w.-]*\.gguf$/i.test(model.file) || !Number.isSafeInteger(model.bytes) || model.bytes <= 0) {
      throw new Error(model.label + " needs a Hub repo, a GGUF filename, and a download size in bytes.");
    }
  }
  if (!catalog.models.some((model) => model.id === catalog.default_model && !model.unavailable_reason)) {
    throw new Error("default_model must point to an available model in models.json.");
  }
  const imports = await caches.open(IMPORTS_CACHE);
  for (const key of await imports.keys()) {
    const response = await imports.match(key);
    const model = await response?.json().catch(() => undefined);
    if (model && REPO_NAME.test(model.repo) && model.id === importedModelId(model.repo) &&
        COMMIT.test(model.revision) && GGUF_PATH.test(model.file) && Number.isSafeInteger(model.bytes) &&
        model.bytes > 0 && typeof model.label === "string" && !ids.has(model.id)) {
      catalog.models.push(model);
      ids.add(model.id);
    }
  }
  return catalog;
}

function importedModelId(repo) {
  return "hf:" + repo.toLowerCase();
}

function parseRepo(input) {
  let repo = input.trim().replace(/\/$/, "");
  if (repo.startsWith("https://")) {
    const url = new URL(repo);
    if (url.origin === HUB_URL && !url.username && !url.password) {
      repo = url.pathname.replace(/^\/|\/$/g, "");
    }
  }
  if (!REPO_NAME.test(repo)) throw new Error("Enter a Hugging Face model repo as owner/model or paste its URL.");
  return repo;
}

function ggufQuantization(file) {
  const name = file.split("/").at(-1);
  return name.match(/(?:^|[. _-])((?:IQ|Q|TQ)\d[\w]*|BF16|F16|F32)\.gguf$/i)?.[1].toUpperCase();
}

async function hubJson(url, options) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(15000), ...options });
  } catch (error) {
    throw new Error("Could not reach Hugging Face. Check your connection and try again.", { cause: error });
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new Error("Hugging Face could not open this public model repository.");
  }
  if (!response.ok) throw new Error("Hugging Face returned HTTP " + response.status + ".");
  return response.json();
}

/*
    lookupHubModel: Find standalone GGUF variants and their sizes at an immutable revision.
*/
export async function lookupHubModel(input, models) {
  const requested_repo = parseRepo(input);
  function checkDuplicate(repo) {
    if (models.some((model) => model.repo?.toLowerCase() === repo.toLowerCase())) {
      throw new Error("This Hugging Face repo is already in your model list.");
    }
  }
  checkDuplicate(requested_repo);
  const info = await hubJson(HUB_URL + "/api/models/" + requested_repo);
  if (info.private || info.gated || info.disabled) {
    throw new Error("Choose a public Hugging Face model with unrestricted downloads.");
  }
  const { id: repo, sha: revision } = info;
  if (!REPO_NAME.test(repo) || !COMMIT.test(revision) || !Array.isArray(info.siblings)) {
    throw new Error("Hugging Face did not return a model revision and file list.");
  }
  checkDuplicate(repo);
  const files = info.siblings.map((entry) => entry?.rfilename)
    .filter((file) => typeof file === "string" && GGUF_PATH.test(file) &&
      !/(?:^|\/)(?:mmproj|mtp|adapter)(?:[-_. ]|$)|-\d+-of-\d+\.gguf$/i.test(file))
    .map((file) => {
      const quantization = ggufQuantization(file);
      const rank = quantization ? PREFERRED_QUANTS.indexOf(quantization) : PREFERRED_QUANTS.length;
      return { file, quantization, rank };
    })
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file));
  if (!files.length) throw new Error("This repo needs a standalone GGUF file in a quantization Kiln can read.");

  const endpoint = HUB_URL + "/api/models/" + repo;
  let sizes;
  try {
    const body = new URLSearchParams({ expand: "false" });
    for (const { file } of files) body.append("paths", file);
    const metadata = await hubJson(endpoint + "/paths-info/" + revision, {
      method: "POST", body,
    });
    sizes = new Map(metadata.filter((entry) => entry.type === "file").map((entry) => [entry.path, entry.size]));
  } catch (error) {
    // Some browser or network configurations block cross-origin POST.
    if (!(error.cause instanceof TypeError)) throw error;
    const metadata = await hubJson(endpoint + "/revision/" + revision + "?blobs=true");
    sizes = new Map((metadata.siblings ?? []).map((entry) => [entry.rfilename, entry.size]));
  }
  const variants = files.map(({ file, quantization }) => ({ file, quantization, bytes: sizes.get(file) }))
    .filter(({ bytes }) => Number.isSafeInteger(bytes) && bytes > 0);
  if (!variants.length) throw new Error("Hugging Face did not return any GGUF file sizes.");
  return { repo, revision, variants };
}

export async function saveHubModel({ repo, revision }, { file, bytes, quantization }) {
  const model = {
    id: importedModelId(repo), repo, revision, file, bytes, quantization, group: "Hugging Face",
    label: repo.split("/")[1].replace(/-GGUF$/i, "") || repo,
  };
  const cache = await caches.open(IMPORTS_CACHE);
  await cache.put(HUB_URL + "/" + repo.toLowerCase(), Response.json(model));
  return model;
}

function modelUrl(model) {
  return HUB_URL + "/" + model.repo +
    "/resolve/" + encodeURIComponent(model.revision ?? "main") + "/" +
    model.file.split("/").map(encodeURIComponent).join("/");
}

async function weightCacheKey(model) {
  const bytes = new TextEncoder().encode(modelUrl(model));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("") + ".gguf";
}

async function getWeightsDirectory(create) {
  if (!navigator.storage?.getDirectory) return undefined;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(WEIGHTS_CACHE, { create });
  } catch (error) {
    if (error.name !== "NotFoundError" && error.name !== "SecurityError") throw error;
  }
}

export async function cachedModel(model) {
  try {
    const directory = await getWeightsDirectory(false);
    if (directory) {
      const names = [await weightCacheKey(model)];
      if (model.legacy_cache_url === modelUrl(model)) names.push(model.file);
      for (const name of names) {
        const handle = await directory.getFileHandle(name).catch((error) => {
          if (error.name !== "NotFoundError") throw error;
        });
        const file = await handle?.getFile();
        if (file?.size > 0) return new File([file], model.file.split("/").at(-1));
      }
    }
  } catch (error) {
    if (error.name !== "NotFoundError" && error.name !== "SecurityError") throw error;
  }
  return (await caches.open(WEIGHTS_CACHE)).match(modelUrl(model));
}

export function formatSize(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + " MB";
  if (bytes >= 1e3) return (bytes / 1e3).toFixed(1) + " KB";
  return bytes + " B";
}

/*
    listStoredModels: Inventory the app's model files without reading their contents.

    Catalog entries group duplicate copies across storage backends. Files left after
    editing the catalog remain visible and removable.
*/
export async function listStoredModels(models) {
  const by_url = new Map();
  const by_file = new Map();
  await Promise.all(models.filter((model) => !model.unavailable_reason).map(async (model) => {
    const url = modelUrl(model);
    by_url.set(url, model);
    by_file.set(await weightCacheKey(model), url);
    if (model.legacy_cache_url === url) by_file.set(model.file, url);
  }));
  const records = new Map();

  function recordFor(url, name) {
    const key = url ?? name;
    if (!records.has(key)) {
      const model = by_url.get(url);
      const unlisted = /^[0-9a-f]{64}\.gguf$/.test(name) ? name.slice(0, 8) : name;
      records.set(key, {
        url, label: model?.label ?? "Unlisted model · " + unlisted, files: [], requests: [],
        bytes: 0, estimated: false, unknown_size: false,
      });
    }
    return records.get(key);
  }

  const directory = await getWeightsDirectory(false);
  if (directory?.values) {
    for await (const handle of directory.values()) {
      if (handle.kind !== "file" || !handle.name.endsWith(".gguf")) continue;
      const file = await handle.getFile().catch((error) => {
        if (error.name !== "NotFoundError") throw error;
      });
      if (!file?.size) continue;
      const record = recordFor(by_file.get(file.name), file.name);
      record.files.push(file.name);
      record.bytes += file.size;
    }
  }
  const cache = await caches.open(WEIGHTS_CACHE);
  for (const request of await cache.keys()) {
    const response = await cache.match(request);
    if (!response) continue;
    const name = new URL(request.url).pathname.split("/").at(-1);
    const record = recordFor(request.url, name);
    record.requests.push(request);
    const reported = Number(response.headers.get("content-length"));
    const catalog_size = by_url.get(request.url)?.bytes;
    record.bytes += reported || catalog_size || 0;
    record.estimated ||= !reported && Boolean(catalog_size);
    record.unknown_size ||= !reported && !catalog_size;
    await response.body?.cancel();
  }
  return [...records.values()].sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
}

async function unloadEngine() {
  const previous = engine;
  engine = loaded_url = undefined;
  await previous?.dispose();
}

export async function removeStoredModel(record) {
  if (record.url && record.url === loaded_url) await unloadEngine();
  const directory = await getWeightsDirectory(false);
  for (const name of record.files) {
    await directory?.removeEntry(name).catch((error) => {
      if (error.name !== "NotFoundError") throw error;
    });
  }
  const cache = await caches.open(WEIGHTS_CACHE);
  for (const request of record.requests) await cache.delete(request);
}

/*
    getDownloadWarnings: Check the selected backend and the storage estimates exposed by the browser.
*/
export async function getDownloadWarnings(model) {
  const warnings = [];
  const storage = await navigator.storage?.estimate?.().catch(() => undefined);
  if (Number.isFinite(storage?.quota) && Number.isFinite(storage?.usage)) {
    const remaining = Math.max(0, storage.quota - storage.usage);
    if (remaining < model.bytes) {
      warnings.push("The browser estimates " + formatSize(remaining) +
        " of storage is available for QuickLLM. The model download needs " + formatSize(model.bytes) + ".");
    }
  }
  const adapter = await getGpuAdapter();
  if (!adapter) {
    warnings.push("WebGPU is unavailable. You can download the model, but generation requires WebGPU.");
  }
  const gpu_buffer_limit = Math.min(
    adapter?.limits?.maxBufferSize ?? Infinity,
    adapter?.limits?.maxStorageBufferBindingSize ?? Infinity,
  );
  if (model.minimum_gpu_buffer_bytes > gpu_buffer_limit) {
    warnings.push("This WebGPU adapter allows " + formatSize(gpu_buffer_limit) +
      " per storage buffer. This model needs at least " + formatSize(model.minimum_gpu_buffer_bytes) + " in one buffer.");
  }
  return warnings;
}

/*
    downloadModel: Stream one GGUF into browser storage with progress and cancellation.

    OPFS commits the file after the response body arrives in full. Cache Storage is the fallback.
*/
export async function downloadModel(model, signal, progress) {
  const url = modelUrl(model);
  const runtime = await caches.open(RUNTIME_CACHE);
  if (!await runtime.match(KILN_URL)) {
    const library = await fetch(KILN_URL, { signal });
    if (!library.ok) throw new Error("Kiln runtime download returned HTTP " + library.status + ".");
    await runtime.put(KILN_URL, library);
  }
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error("Model download returned HTTP " + response.status + ".");
  const content_length = Number(response.headers.get("content-length"));
  const total = content_length || model.bytes;
  const started_at = performance.now();
  let loaded = 0;
  let last_report = -Infinity;
  const meter = new TransformStream({
    transform(chunk, controller) {
      signal.throwIfAborted();
      loaded += chunk.byteLength;
      const now = performance.now();
      if (now - last_report >= 100) {
        progress({ loaded, total, rate: loaded * 1000 / Math.max(now - started_at, 1) });
        last_report = now;
      }
      controller.enqueue(chunk);
    },
    flush() {
      progress({ loaded, total: loaded, rate: loaded * 1000 / Math.max(performance.now() - started_at, 1) });
    },
  });
  const directory = await getWeightsDirectory(true);
  const body = response.body.pipeThrough(meter, { signal });
  if (directory) {
    const handle = await directory.getFileHandle(await weightCacheKey(model), { create: true });
    if (typeof handle.createWritable === "function") {
      await body.pipeTo(await handle.createWritable(), { signal });
      return;
    }
  }
  const cache = await caches.open(WEIGHTS_CACHE);
  const headers = new Headers({ "content-type": "application/octet-stream" });
  if (content_length > 0) headers.set("content-length", String(content_length));
  await cache.put(url, new Response(body, { headers }));
}

function getKiln() {
  kiln ??= import(KILN_URL).catch((error) => {
    kiln = undefined;
    throw error;
  });
  return kiln;
}

function toolDefinitions(chat_id, signal, on_tool) {
  function track(name, execute) {
    return async (args) => {
      signal.throwIfAborted();
      const call = { name, args, state: "running" };
      on_tool?.(call);
      try {
        const result = await execute(args, call);
        call.state = "complete";
        return result;
      } catch (error) {
        call.state = "error";
        call.detail = error?.message ?? String(error);
        throw error;
      } finally {
        on_tool?.(call);
      }
    };
  }
  return [
    {
      type: "function",
      function: {
        name: "shell",
        description: "List files (ls), read (cat), write (write), append (append), create a directory (mkdir), or remove a file or empty directory (rm). Use paths relative to the chat directory.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", enum: ["ls", "cat", "write", "append", "mkdir", "rm"] },
            path: { type: "string" },
            content: { type: "string", description: "Text for write or append. Use an empty string for other commands." },
          },
          required: ["command", "path", "content"],
          additionalProperties: false,
        },
      },
      execute: track("shell", async (args, call) => {
        const { text, file, removed_file } = await runShell(chat_id, args, signal);
        if (file) call.output_files = [file];
        if (removed_file) call.removed_file = removed_file;
        return text;
      }),
    },
    {
      type: "function",
      function: {
        name: "python",
        description: "Run Python 3 with NumPy, Matplotlib, and pandas in a fresh sandbox. Use print() for text and matplotlib.pyplot.show() for plots. Write files to paths relative to the current directory to attach them to the reply. Python's working directory is temporary.",
        parameters: {
          type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false,
        },
      },
      execute: track("python", async ({ code }, call) => {
        const { result, plots, files } = await runPythonTool(chat_id, code, signal);
        const summary = [];
        if (plots.length) {
          call.plots = plots;
          summary.push(plots.length === 1 ? "Displayed 1 plot in the chat." : "Displayed " + plots.length + " plots in the chat.");
        }
        if (files.length) {
          call.output_files = files;
          summary.push("Attached files: " + files.map((file) => file.path).join(", "));
        }
        if (result !== "(no output)" || !summary.length) summary.push(result);
        return summary.join("\n");
      }),
    },
  ];
}

function formatPlainToolCall(text, tools) {
  try {
    const call = JSON.parse(text);
    if (!call || Object.keys(call).length !== 2) return text;
    const tool = tools.find((entry) => entry.function.name === call.name);
    const args = call.arguments;
    if (!tool || !args || typeof args !== "object" || Array.isArray(args)) return text;
    const { required, properties } = tool.function.parameters;
    if (Object.keys(args).length !== required.length) return text;
    for (const name of required) {
      if (typeof args[name] !== properties[name].type) return text;
      if (properties[name].enum && !properties[name].enum.includes(args[name])) return text;
    }
    return "<tool_call>" + JSON.stringify(call) + "</tool_call>";
  } catch {
    return text;
  }
}

/*
    adaptToolChat: Normalize whole-reply JSON calls emitted by the compact GGUF model.

    Pass other responses through as a stream and let Kiln handle its native tool tags.
*/
function adaptToolChat(model, tools, on_stats) {
  return {
    async *chat(messages, options) {
      let prefix = "";
      let plain_text = false;
      const stream = model.chat(messages, options);
      for await (const delta of stream) {
        if (plain_text) {
          yield delta;
          continue;
        }
        prefix += delta;
        const start = prefix.trimStart();
        if (start && !start.startsWith("{")) {
          plain_text = true;
          yield prefix;
        }
      }
      on_stats(await stream.stats);
      if (!plain_text && prefix) yield formatPlainToolCall(prefix, tools);
    },
  };
}

export function estimateTokens(text) {
  return Math.ceil(new TextEncoder().encode(text).length / 4);
}

export function getInputUsage(messages) {
  return messages.reduce((total, message) => total + estimateTokens(message.content) + 4, 3);
}

/*
    estimateChatMemory: Estimate the active context's KV slots using the catalog profile.

    GGUF file bytes are a size reference for weights, not a runtime allocation reading.
*/
export function estimateChatMemory(model, context_tokens) {
  const info = loaded_url === modelUrl(model) ? engine?.info : undefined;
  const capacity = Number.isSafeInteger(info?.maxSeq) && info.maxSeq > 0 ? info.maxSeq : CONTEXT_LIMIT;
  const profile = model.kv_cache;
  if (!Array.isArray(profile) || !profile.length ||
      profile.some((row) => !row || !Number.isSafeInteger(row.bytes_per_token) || row.bytes_per_token <= 0 ||
        (row.slots !== undefined && (!Number.isSafeInteger(row.slots) || row.slots <= 0)))) {
    return { capacity, weights: model.bytes };
  }
  const cacheBytes = (tokens) => profile.reduce((total, row) =>
    total + row.bytes_per_token * Math.min(Math.max(0, tokens), capacity, row.slots ?? capacity), 0);
  const used = cacheBytes(context_tokens);
  return { capacity, weights: model.bytes, used, reserved: cacheBytes(capacity) - used };
}

export function buildMessages(prompt, history, use_tools) {
  const system = use_tools ? prompt + "\n\n" + TOOL_INSTRUCTIONS : prompt;
  return [
    { role: "system", content: system },
    ...history.filter(({ role, markdown }) => role !== "assistant" || markdown.trim())
      .map(({ role, markdown }) => ({ role, content: markdown })),
  ];
}

async function getBudget(input, requested) {
  wasm ??= fetch(new URL("../wasm/kiln_bridge.wasm", import.meta.url))
    .then((response) => {
      if (!response.ok) throw new Error("WASM scaffold unavailable.");
      return WebAssembly.instantiateStreaming(response);
    })
    .then(({ instance }) => instance.exports.responseTokenBudget)
    .catch(() => (capacity, used, limit) => Math.max(0, Math.min(limit, capacity - used)));
  return (await wasm)(CONTEXT_LIMIT, input, requested);
}

function finishReply(text, stats, limit, unfinished = false) {
  if (stats?.stopReason === "maxTokens") {
    return { text, state: "length", detail: "The model reached this reply’s limit of " + limit + " tokens." };
  }
  if (stats?.stopReason === "context") {
    return { text, state: "length", detail: "The model ran out of context space while generating this reply." };
  }
  if (stats?.stopReason === "abort") {
    return { text, state: "stopped", detail: "The model stopped generating before it finished the reply." };
  }
  if (unfinished) {
    return { text, state: "error", detail: "The reply reached the four-round tool-call limit." };
  }
  if (!text?.trim()) {
    return { text: "", state: "error", detail: "The model returned an empty reply." };
  }
  return { text, state: "complete" };
}

/*
    generate: Load the cached model on WebGPU and stream a reply or a bounded tool run.

    Model changes dispose the old inference engine to release its allocations.
*/
export async function generate({ model, chat, messages, signal, on_text, on_tool, on_load, on_budget, on_stats }) {
  const url = modelUrl(model);
  const options = chat.settings;
  const max_tokens = await getBudget(getInputUsage(messages), options.max_tokens);
  if (max_tokens < 1) throw new Error("This chat has reached its context limit. Start a new chat.");
  on_budget?.(max_tokens);
  const needs_load = url !== loaded_url;
  if (needs_load) on_load?.({});
  let runtime;
  try {
    runtime = await getKiln();
    signal.throwIfAborted();
    if (needs_load) {
      const response = await cachedModel(model);
      if (!response) throw new Error("Download this model first.");
      await unloadEngine();
      const file = response instanceof File ? response : new File([await response.blob()], model.file.split("/").at(-1));
      signal.throwIfAborted();
      const next_engine = await runtime.load(file, {
        device: "gpu", maxSeq: CONTEXT_LIMIT, onProgress: on_load,
      });
      if (signal.aborted) {
        await next_engine.dispose();
        signal.throwIfAborted();
      }
      engine = next_engine;
      loaded_url = url;
    }
  } finally {
    if (needs_load) on_load?.(null);
  }
  const config = { signal, maxTokens: max_tokens, temperature: options.temperature, topK: options.top_k, topP: options.top_p };
  if (options.tools && model.tools) {
    const tools = toolDefinitions(chat.id, signal, on_tool);
    let round_text = "";
    let stats;
    const adapted = adaptToolChat(engine, tools, (value) => {
      stats = value;
      on_stats?.(value);
    });
    const result = await runtime.runTools(adapted, messages, {
      ...config, tools, maxRounds: 4,
      onText(delta) {
        round_text += delta;
        on_text(round_text.split("<tool_call>")[0].replace(/<[^>\n]*$/, ""));
      },
      onToolCall() {
        round_text = "";
      },
    });
    signal.throwIfAborted();
    let text = result.content ?? "";
    if (result.steps.length && (!result.content?.trim() || /^\s*\{\s*"name"\s*:/.test(result.content))) {
      text = result.steps.map((step) => {
        const value = step.error ?? step.result;
        const output = typeof value === "string" ? value : JSON.stringify(value ?? null);
        return "**" + step.call.function.name + "**\n\n" + output;
      }).join("\n\n");
    }
    return finishReply(text, stats, max_tokens, result.unfinished);
  }
  let text = "";
  const stream = engine.chat(messages, config);
  for await (const chunk of stream) {
    signal.throwIfAborted();
    text += chunk;
    on_text(text);
  }
  const stats = await stream.stats;
  on_stats?.(stats);
  signal.throwIfAborted();
  return finishReply(text, stats, max_tokens);
}

async function getGpuAdapter() {
  try {
    return await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  } catch {
    return undefined;
  }
}

export async function detectGpu() {
  const adapter = await getGpuAdapter();
  if (!adapter) return;
  const info = adapter.info;
  const name = info?.description || [info?.vendor, info?.architecture].filter(Boolean).join(" ");
  return name ? "GPU · " + name : "WebGPU";
}
