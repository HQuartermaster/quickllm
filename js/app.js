/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    app.js
    QuickLLM workspace UI and chat orchestration.
*/

import {
  appendMessage, deleteChat, GENERATION_FIELDS, getMessages, newChat, putRecord, readAll, readChatExport,
  readOne, removePrompt, resolveChatSettings, updateChat,
} from "./storage.js";
import { renderMarkdown, saveFile, showImage } from "./markdown.js";
import { splitThinking } from "./thinking.js";
import { readAnalytics, renderAnalytics } from "./analytics.js";
import { animateReply } from "./reply-animation.js";
import { animateTranscript } from "./transcript-scroll.js";
import { createZip } from "./zip.js";
import {
  buildMessages, cachedModel, detectGpu, downloadModel, estimateChatMemory, estimateTokens,
  formatSize, generate, getDownloadWarnings, getInputUsage, loadModelCatalog, lookupHubModel,
  removeStoredModel, saveHubModel,
} from "./models.js";

const DEFAULT_PROMPT = { id: "default", name: "default.md", body: "" };
const $ = (id) => document.getElementById(id);
const available = new Set();
const MEMORY_BUDGET_KEY = "quickllm-memory-webgpu";
const WEBGPU_UNAVAILABLE = "WebGPU is unavailable. A WebGPU adapter is required to generate replies.";
const GIB = 1024 ** 3;
const transcript_scroll = animateTranscript($("transcript"), $("transcript_content"));
const streaming_text = new WeakMap();
let catalog;
let gpu_label;
let memory_budget;
let chats = [];
let prompts = [];
let chat;
let history = [];
let workspace_files = {};
let prompt_id = "default";
let view = "chats";
let download;
let checking_download = false;
let generation;
let deleting_model = false;
let chat_menu_id;
let settings_chat_id;
let display_version = 0;
let notice_timer;
let analytics_revision = 0;
let hub_lookup;

function status(text, visible = true) {
  const notice = $("status");
  notice.textContent = text;
  notice.classList.toggle("sr-only", !visible);
  clearTimeout(notice_timer);
  if (visible) notice_timer = setTimeout(() => notice.classList.add("sr-only"), 6000);
}

function action(handler) {
  return (...args) => {
    Promise.resolve().then(() => handler(...args)).catch((error) => status(error.message || String(error)));
  };
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "./icons.svg#" + name);
  svg.append(use);
  return svg;
}

function addOption(select, value, label) {
  select.add(new Option(label, value));
}

function getModel(id) {
  return catalog.models.find((model) => model.id === id);
}

function modelChoice(model) {
  const capability = icon(model.tools ? "hammer" : "chat");
  if (model.tools) capability.classList.add("model-tools-icon");
  const name = document.createElement("span");
  name.className = "model-choice-name";
  name.textContent = model.label;
  const size = document.createElement("span");
  size.className = "model-choice-size";
  size.textContent = model.bytes ? formatSize(model.bytes) : "—";
  return [capability, name, size];
}

function modelChoiceLabel(model) {
  return [model.tools ? "Tools" : "Chat", model.label,
    model.unavailable_reason ?? formatSize(model.bytes)].join(", ");
}

function fillModelOptions() {
  const list = $("model_options");
  list.replaceChildren();
  const groups = new Map();
  for (const [index, model] of catalog.models.entries()) {
    const name = model.group ?? "Models";
    if (!groups.has(name)) {
      const group = document.createElement("div");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", name);
      const heading = document.createElement("div");
      heading.className = "model-option-group";
      heading.setAttribute("aria-hidden", "true");
      heading.textContent = name;
      group.append(heading);
      list.append(group);
      groups.set(name, group);
    }
    const option = document.createElement("div");
    option.className = "model-choice";
    option.id = "model_option_" + index;
    option.dataset.modelId = model.id;
    option.setAttribute("role", "option");
    option.setAttribute("aria-label", modelChoiceLabel(model));
    option.setAttribute("aria-selected", String(model.id === chat?.model_id));
    if (model.unavailable_reason) option.setAttribute("aria-disabled", "true");
    option.title = model.unavailable_reason ?? model.label;
    option.append(...modelChoice(model));
    groups.get(name).append(option);
  }
  closeModelOptions();
}

function closeModelOptions() {
  $("model_options").hidden = true;
  $("model").setAttribute("aria-expanded", "false");
  $("model").removeAttribute("aria-activedescendant");
  $("model_options").querySelector("[data-active]")?.removeAttribute("data-active");
}

function openModelOptions() {
  $("model_options").hidden = false;
  $("model").setAttribute("aria-expanded", "true");
  focusModelOption($("model_options").querySelector('[aria-selected="true"]'));
}

function focusModelOption(option) {
  if (!option) return;
  $("model_options").querySelector("[data-active]")?.removeAttribute("data-active");
  option.setAttribute("data-active", "");
  $("model").setAttribute("aria-activedescendant", option.id);
  option.scrollIntoView({ block: "nearest" });
}

function chooseModelOption(option) {
  if (!option || option.hasAttribute("aria-disabled")) return;
  closeModelOptions();
  return selectModel(option.dataset.modelId);
}

function handleModelKeys(event) {
  const list = $("model_options");
  if (event.key === "Escape" && !list.hidden) {
    event.stopPropagation();
    closeModelOptions();
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const was_open = !list.hidden;
    if (!was_open) openModelOptions();
    const options = [...list.querySelectorAll('[role="option"]:not([aria-disabled="true"])')];
    const current = options.indexOf(list.querySelector("[data-active]"));
    if (event.key === "Home") focusModelOption(options[0]);
    else if (event.key === "End") focusModelOption(options.at(-1));
    else if (was_open) {
      const offset = event.key === "ArrowDown" ? 1 : -1;
      focusModelOption(options[Math.max(0, Math.min(options.length - 1, current + offset))]);
    }
  } else if ((event.key === "Enter" || event.key === " ") && !list.hidden) {
    event.preventDefault();
    return chooseModelOption(list.querySelector("[data-active]"));
  }
}

function getPrompt(id) {
  return prompts.find((entry) => entry.id === id) ?? DEFAULT_PROMPT;
}

function renderList() {
  if (view === "analytics") return;
  const list = $("items");
  list.replaceChildren();
  $("model_repo_form").hidden = view !== "models";
  $("add_button").hidden = view !== "chats";
  $("add_prompt").hidden = view !== "prompts";
  $("sidebar_heading").hidden = view === "chats";
  if (view === "models") {
    $("list_heading").textContent = "Models";
    renderModelList(list);
    return;
  }
  $("list_heading").textContent = view === "chats" ? "Chats" : "System prompts";
  const entries = view === "chats" ? chats : prompts;
  for (const entry of entries) {
    const row = document.createElement("button");
    row.className = "row";
    row.type = "button";
    const current = view === "chats" ? chat?.id : prompt_id;
    if (entry.id === current) row.setAttribute("aria-current", "true");
    row.append(icon(view === "chats" ? "chat" : "computer"));
    const name = document.createElement("span");
    name.className = "item-name";
    name.textContent = entry.title ?? entry.name;
    row.title = name.textContent;
    row.append(name);
    if (entry.bookmarked) {
      const star = document.createElement("span");
      star.textContent = "★";
      star.setAttribute("aria-label", "Bookmarked");
      row.append(star);
    }
    row.onclick = action(async () => {
      toggleSidebar(false);
      if (view === "chats") await selectChat(entry.id);
      else selectPrompt(entry.id);
    });
    if (view === "chats") {
      row.oncontextmenu = (event) => {
        event.preventDefault();
        openMenu(entry.id, event.clientX, event.clientY);
      };
    }
    const item = document.createElement("li");
    item.append(row);
    list.append(item);
  }
}

function renderModelList(list) {
  for (const model of catalog.models) {
    const item = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row model-row";
    row.dataset.modelId = model.id;
    row.title = model.repo ?? model.label;
    const label = document.createElement("span");
    label.className = "item-name";
    label.textContent = model.label;
    const detail = document.createElement("span");
    detail.className = "muted";
    row.append(label, detail);
    row.onclick = action(async () => {
      await selectModel(model.id);
      if (matchMedia("(max-width: 680px)").matches) toggleSidebar(false);
    });
    item.append(row);
    list.append(item);
  }
  updateModelRows();
}

function updateModelRows() {
  if (view !== "models") return;
  for (const row of $("items").querySelectorAll("[data-model-id]")) {
    const model = getModel(row.dataset.modelId);
    const detail = model.unavailable_reason ?? (model.quantization ? model.quantization + " · " : "") +
      formatSize(model.bytes) +
      (available.has(model.id) ? " · Cached" : download?.model.id === model.id ? " · Downloading" : "");
    if (row.lastChild.textContent !== detail) row.lastChild.textContent = detail;
    row.disabled = Boolean(generation || model.unavailable_reason);
    row.setAttribute("aria-current", String(chat?.model_id === model.id));
  }
}

async function selectModel(id) {
  const model = getModel(id);
  if (!chat || generation || !model || model.unavailable_reason || chat.model_id === id) return;
  const current_id = chat.id;
  await updateChat(current_id, (entry) => ({ ...entry, model_id: id }));
  if (chat.id === current_id) await selectChat(current_id);
}

async function addHubModel(event) {
  event.preventDefault();
  const button = $("add_model");
  if (button.disabled) return;
  const input = $("model_repo");
  const variants = $("model_variant");
  const spinner = $("model_lookup_spinner");
  const feedback = $("model_repo_status");
  const lookup = hub_lookup;
  button.disabled = input.disabled = variants.disabled = true;
  spinner.hidden = Boolean(lookup);
  feedback.textContent = lookup ? "Saving model…" : "Looking up the repo…";
  try {
    if (lookup) {
      const model = await saveHubModel(lookup, lookup.variants[variants.selectedIndex]);
      catalog.models.push(model);
      if (await cachedModel(model).catch(() => undefined)) available.add(model.id);
      fillModelOptions();
      renderList();
      input.value = "";
      resetHubLookup();
      feedback.textContent = model.label + " added.";
    } else {
      hub_lookup = await lookupHubModel(input.value, catalog.models);
      variants.replaceChildren(...hub_lookup.variants.map(({ quantization, bytes }, index) =>
        new Option((quantization ?? "Unspecified") + " · " + formatSize(bytes), index)));
      updateHubVariant();
      $("model_variants").hidden = false;
      button.textContent = "Add selected model";
      feedback.textContent = "Choose a GGUF variant.";
    }
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    spinner.hidden = true;
    button.disabled = input.disabled = variants.disabled = false;
    if (!lookup && hub_lookup && view === "models") variants.focus();
  }
}

function updateHubVariant() {
  $("model_variant_file").textContent = hub_lookup?.variants[$("model_variant").selectedIndex]?.file ?? "";
}

function resetHubLookup() {
  hub_lookup = undefined;
  $("model_variants").hidden = true;
  $("add_model").textContent = "Add model";
  $("model_repo_status").textContent = "";
}

function renderControls() {
  if (!chat) return;
  const picker = $("model");
  if (picker.dataset.modelId !== chat.model_id) {
    const model = getModel(chat.model_id);
    picker.replaceChildren(...modelChoice(model));
    picker.dataset.modelId = model.id;
    picker.title = model.label;
    picker.setAttribute("aria-label", "Chat model, " + modelChoiceLabel(model));
    for (const option of $("model_options").querySelectorAll("[data-model-id]")) {
      option.setAttribute("aria-selected", String(option.dataset.modelId === model.id));
    }
  }
  picker.disabled = Boolean(generation);
  if (generation && !$("model_options").hidden) closeModelOptions();
  $("send").disabled = !gpu_label || Boolean(generation || deleting_model);
  $("send").hidden = Boolean(generation);
  $("stop").disabled = !generation || generation.controller.signal.aborted;
  $("stop").hidden = !generation;
  $("settings_button").disabled = Boolean(generation);
  const model_active = download?.model.id === chat.model_id;
  const cached = available.has(chat.model_id);
  const label = model_active ? "Download progress" : cached ? "Model cached" : "Download model";
  const button = $("download_button");
  button.title = label;
  button.setAttribute("aria-label", label);
  if (model_active) {
    const percent = download.total ? Math.min(100, Math.round(download.loaded * 100 / download.total)) : 0;
    const ring = document.createElement("span");
    ring.className = "meter";
    ring.style.setProperty("--fill", percent + "%");
    ring.textContent = percent + "%";
    button.replaceChildren(ring);
    $("download_file").textContent = download.model.file;
    const progress = $("download_progress");
    if (download.total) {
      progress.max = download.total;
      progress.value = download.loaded;
    } else progress.removeAttribute("value");
    $("download_stats").textContent = formatSize(download.loaded) + " / " +
      (download.total ? formatSize(download.total) : "…") + " (" + Math.round(download.rate / 1024) + " KiB/s)";
  } else {
    button.replaceChildren(icon(cached ? "check" : "download"));
    $("download_panel").hidden = true;
  }
  $("empty_hint").textContent = !gpu_label ? WEBGPU_UNAVAILABLE : cached ? "Type a message below to chat with your local model." :
    "Use the download button to get a model, then type a message below.";
  for (const button of document.querySelectorAll("[data-delete-model]")) {
    button.disabled = Boolean(generation || download || deleting_model);
  }
  updateModelRows();
  renderContext();
}

function renderContext() {
  if (!chat) return;
  const model = getModel(chat.model_id);
  const messages = buildMessages(getPrompt(chat.settings.prompt_id).body, history, chat.settings.tools && model.tools);
  const input = history.length ? getInputUsage(messages) : 0;
  const output = generation?.chat_id === chat.id ? estimateTokens(generation.text) : 0;
  const memory = estimateChatMemory(model, input + output);
  const percent = Math.min(100, Math.round((input + output) * 100 / memory.capacity));
  const meter = $("context_meter");
  meter.textContent = percent + "%";
  meter.style.setProperty("--fill", percent + "%");
  if ($("context_panel").hidden) return;
  const details = $("context_details");
  details.replaceChildren();
  for (const [label, value] of [
    ["Prompt and history (est.)", input],
    ["Current reply (est.)", output],
    ["Context capacity", memory.capacity],
    ["Response limit", chat.settings.max_tokens],
  ]) {
    const term = document.createElement("dt");
    const count = document.createElement("dd");
    term.textContent = label;
    count.textContent = value.toLocaleString();
    details.append(term, count);
  }
  renderMemoryMap(memory);
}

function restoreMemoryBudget() {
  try {
    const saved = Number(window.localStorage.getItem(MEMORY_BUDGET_KEY));
    if (Number.isFinite(saved) && saved >= .1) {
      memory_budget = saved;
      $("memory_budget_input").value = saved;
    }
  } catch {
    // Leave the budget unset if persistence is unavailable.
  }
}

function renderMemoryMap(memory) {
  const bar = $("memory_map");
  const legend = $("memory_legend");
  const budget = memory_budget;
  const budget_bytes = budget ? budget * GIB : 0;
  const total = memory.weights + (memory.used ?? 0) + (memory.reserved ?? 0);
  let remaining_bar = budget_bytes;
  const complete_estimate = memory.used !== undefined;
  const left = budget_bytes && complete_estimate ? Math.max(0, budget_bytes - total) : undefined;
  const usage = $("memory_usage");
  usage.dataset.overBudget = Boolean(budget_bytes && total > budget_bytes);
  usage.textContent = budget
    ? (complete_estimate ? "" : "At least ") + Math.round(total * 100 / budget_bytes) + "% of " + budget + " GiB VRAM"
    : "Set a VRAM budget to scale the bar.";
  bar.replaceChildren();
  legend.replaceChildren();
  for (const [label, key, bytes] of [
    ["Weights (GGUF file size)", "weights", memory.weights],
    ["KV cache (estimated used)", "kv-used", memory.used],
    ["KV cache (estimated headroom)", "kv-free", memory.reserved],
    ["Remaining budget", "available", left],
  ]) {
    if (bytes > 0 && remaining_bar > 0) {
      const segment = document.createElement("span");
      segment.className = "memory-" + key;
      const shown = Math.min(bytes, remaining_bar);
      segment.style.flex = "0 0 " + (shown * 100 / budget_bytes) + "%";
      remaining_bar -= shown;
      bar.append(segment);
    }
    const term = document.createElement("dt");
    const swatch = document.createElement("span");
    swatch.className = "memory-key memory-" + key;
    swatch.setAttribute("aria-hidden", "true");
    term.append(swatch, label);
    const value = document.createElement("dd");
    value.textContent = bytes === undefined ? "Unavailable" : formatSize(bytes);
    legend.append(term, value);
  }
  const over = total > budget_bytes ? formatSize(Math.round(total - budget_bytes)) + " over budget. " : "";
  $("memory_note").textContent = (budget_bytes ? over : "") +
    (reported && !configured ? "Scale uses the browser’s rounded total RAM estimate. " : "") +
    "Weights and KV cache are estimates. Other runtime buffers are excluded.";
}

function makeReplyMarker(state, detail) {
  const rail = document.createElement("div");
  rail.className = "reply-marker-rail";
  const marker = document.createElement(state && state !== "complete" ? "button" : "span");
  marker.className = "reply-marker";
  if (!state) {
    marker.classList.add("streaming");
    marker.setAttribute("role", "progressbar");
    marker.setAttribute("aria-label", "Estimated reply length");
  } else if (state === "complete") {
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", "Reply complete");
    marker.title = "Reply complete";
    marker.append(icon("check"));
  } else {
    const title = state === "length" ? "Reply cut short" : state === "stopped" ? "Reply stopped" : "Reply failed";
    marker.type = "button";
    marker.classList.add("issue");
    marker.textContent = "!";
    marker.title = title + " · Show details";
    marker.setAttribute("aria-label", title + ". Show details");
    marker.onclick = () => {
      $("reply_issue_title").textContent = title;
      $("reply_issue_detail").textContent = detail || title + " before completion.";
      $("reply_issue").showModal();
    };
  }
  rail.append(marker);
  return rail;
}

function openThinking(row) {
  return new Set([...row.querySelectorAll(".thinking-block[open]")].map((block) => block.dataset.part));
}

function renderAssistantBody(body, markdown, streaming, open_thinking) {
  const parts = splitThinking(markdown, streaming);
  if (!streaming && !parts.some((part) => part.thinking)) {
    renderMarkdown(body, parts[0]?.text ?? "", workspace_files, status);
    return parts.length > 0;
  }
  for (const [index, part] of parts.entries()) {
    const tag = part.thinking ? "details" : "div";
    let section = body.children[index];
    if (section?.localName !== tag) {
      const next = document.createElement(tag);
      if (section) section.replaceWith(next);
      else body.append(next);
      section = next;
      if (part.thinking) {
        section.className = "thinking-block";
        section.dataset.part = String(index);
        section.open = open_thinking?.has(section.dataset.part) ?? false;
        const summary = document.createElement("summary");
        const label = document.createElement("span");
        label.textContent = "Thinking...";
        summary.append(icon("chevron"), label);
        section.append(summary, document.createElement("pre"));
      } else section.className = "markdown";
    }
    if (part.thinking) {
      section.dataset.state = part.pending ? "running" : "complete";
      if (section.lastChild.textContent !== part.text) section.lastChild.textContent = part.text;
    } else if (streaming) appendStreamingText(section, part.text);
    else renderMarkdown(section, part.text, workspace_files, status);
  }
  while (body.children.length > parts.length) body.lastElementChild.remove();
  return parts.length > 0;
}

function makeMessage(role, markdown, state, model_id, detail, reply_id, open_thinking) {
  const article = document.createElement("article");
  article.dataset.role = role;
  if (reply_id) article.dataset.replyId = reply_id;
  const speaker = document.createElement("strong");
  speaker.className = "speaker";
  const model = getModel(model_id);
  speaker.textContent = role === "user" ? "You" : role === "tool" ? "Tool" : model?.label ?? "Assistant";
  const body = document.createElement("div");
  body.className = "markdown";
  if (role === "assistant") {
    if (!renderAssistantBody(body, markdown, false, open_thinking) && state) {
      body.classList.add("muted");
      body.textContent = "No reply text.";
    }
  } else {
    renderMarkdown(body, markdown, workspace_files, status);
  }
  article.append(speaker, body);
  if (role === "assistant") article.append(makeReplyMarker(state, detail));
  return article;
}

function toolRows(call, model_id, open, open_thinking) {
  const rows = [];
  if (call.before?.trim()) {
    const prelude = makeMessage("assistant", call.before, undefined, model_id, undefined, call.id, open_thinking);
    prelude.querySelector(".reply-marker-rail").remove();
    rows.push(prelude);
  }
  const details = document.createElement("details");
  details.className = "tool-call";
  details.dataset.toolId = call.id;
  details.open = open;
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.textContent = "Executing tool call: " + call.trace.name;
  summary.append(icon("chevron"), label);
  const command = document.createElement("pre");
  command.textContent = call.trace.name === "python" && typeof call.trace.args?.code === "string"
    ? call.trace.args.code : JSON.stringify(call.trace.args, null, 2);
  details.append(summary, command);
  const result = document.createElement("div");
  result.append(details);
  updateToolRow(result, call.trace);
  rows.push(result);
  return rows;
}

function updateToolRow(result, trace) {
  const row = result.querySelector(".tool-call");
  if (row.dataset.state === trace.state) return;
  row.dataset.state = trace.state;
  if (trace.detail) {
    const detail = document.createElement("p");
    detail.textContent = trace.detail;
    row.append(detail);
  }
  if (trace.plots?.length) {
    const plots = document.createElement("div");
    plots.className = "tool-plots";
    for (const [index, png] of trace.plots.entries()) {
      const image = document.createElement("img");
      image.alt = "Python plot " + (index + 1);
      plots.append(image);
      showImage(image, "data:image/png;base64," + png, "plot-" + (index + 1) + ".png", status);
    }
    result.append(plots);
  }
}

function outputFileCards(files) {
  const cards = document.createElement("div");
  cards.className = "output-files";
  for (const { path, blob } of files) {
    const filename = path.split("/").at(-1);
    const card = document.createElement("button");
    card.type = "button";
    card.className = "output-file";
    card.setAttribute("aria-label", "Download " + path + ", " + formatSize(blob.size));
    const name = document.createElement("strong");
    name.textContent = path;
    const size = document.createElement("small");
    size.textContent = formatSize(blob.size);
    card.append(name, size, icon("download"));
    card.onclick = () => saveFile(blob, filename);
    cards.append(card);
  }
  return cards;
}

function renderMessages() {
  $("empty").hidden = history.length > 0;
  const open_tools = new Set([...$("messages").querySelectorAll(".tool-call[open]")].map((row) => row.dataset.toolId));
  const open_thinking = new Map([...$("messages").querySelectorAll("[data-reply-id]:has(.thinking-block[open])")]
    .map((row) => [row.dataset.replyId, openThinking(row)]));
  const rows = history.flatMap((entry) => {
    const model_id = entry.model_id ?? chat.model_id;
    return [
      ...(entry.tool_calls ?? []).flatMap((call) => toolRows(call, model_id, open_tools.has(call.id), open_thinking.get(call.id))),
      makeMessage(entry.role, entry.markdown, entry.state ?? "complete", model_id, entry.detail, entry.id, open_thinking.get(entry.id)),
      ...(entry.output_files?.length ? [outputFileCards(entry.output_files)] : []),
    ];
  });
  const last = history.at(-1);
  if (last?.role === "assistant" && Number.isFinite(last.reply_metrics?.elapsed_ms)) {
    const { elapsed_ms, tokens_per_second } = last.reply_metrics;
    const metrics = document.createElement("small");
    metrics.className = "reply-performance";
    metrics.textContent = (elapsed_ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " s";
    if (Number.isFinite(tokens_per_second)) {
      metrics.textContent += " · " + tokens_per_second.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " tokens/s";
    }
    rows.push(metrics);
  }
  $("messages").replaceChildren(...rows);
  renderTurn(open_tools, open_thinking);
}

function renderTurn(open_tools, open_thinking) {
  const turn = generation?.chat_id === chat?.id ? generation : undefined;
  renderModelLoading(turn);
  for (const [index, call] of (turn?.calls ?? []).entries()) {
    const row = $("messages").querySelector('[data-live-tool="' + index + '"]');
    if (row) {
      updateToolRow(row, call.trace);
      continue;
    }
    const previous_reply = $("messages").querySelector("[data-live=assistant]");
    const expanded = previous_reply ? openThinking(previous_reply) : open_thinking?.get(call.id);
    const rows = toolRows(call, turn.model_id, open_tools?.has(call.id), expanded);
    rows.at(-1).dataset.liveTool = index;
    previous_reply?.remove();
    $("messages").append(...rows);
  }
  const row = updateLiveMessage(turn?.display_text, turn?.model_id, turn?.chat_id, open_thinking?.get(turn?.chat_id));
  if (row) updateReplyProgress(row, turn);
  transcript_scroll.follow();
  renderContext();
}

function renderModelLoading(turn) {
  $("model_loading").hidden = !turn?.loading;
  if (!turn?.loading) return;
  const title = turn.controller.signal.aborted ? "Stopping model load…" : "Preparing " + getModel(turn.model_id).label + "…";
  if ($("model_loading_title").textContent !== title) $("model_loading_title").textContent = title;
  const progress = $("model_loading_progress");
  const { loaded, total } = turn.loading;
  if (Number.isFinite(loaded) && Number.isFinite(total) && total > 0) {
    progress.max = total;
    progress.value = Math.min(loaded, total);
    $("model_loading_detail").textContent = formatSize(loaded) + " / " + formatSize(total);
  } else {
    progress.removeAttribute("value");
    $("model_loading_detail").textContent = "";
  }
}

function updateLiveMessage(markdown, model_id, reply_id, open_thinking) {
  const messages = $("messages");
  const row = messages.querySelector("[data-live=assistant]");
  if (!markdown) {
    row?.remove();
    return;
  }
  const live = row ?? makeMessage("assistant", "", undefined, model_id, undefined, reply_id);
  const body = live.querySelector(".markdown");
  if (!renderAssistantBody(body, markdown, true, open_thinking)) {
    row?.remove();
    return;
  }
  if (!row) {
    live.dataset.live = "assistant";
    messages.append(live);
  }
  return live;
}

/*
    appendStreamingText: Animate new glyphs without rebuilding the existing reply.
*/
function appendStreamingText(body, text) {
  let previous = streaming_text.get(body) ?? "";
  if (text === previous) return;
  if (!text.startsWith(previous)) {
    previous = "";
    body.replaceChildren();
  }
  body.classList.add("streaming-text");
  const chunk = document.createElement("span");
  chunk.className = "reply-reveal";
  chunk.textContent = text.slice(previous.length);
  function settle() {
    const earlier = chunk.previousSibling;
    if (earlier?.nodeType === Node.TEXT_NODE) {
      earlier.appendData(chunk.textContent);
      chunk.remove();
    } else chunk.replaceWith(document.createTextNode(chunk.textContent));
  }
  body.append(chunk);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) settle();
  else chunk.addEventListener("animationend", settle, { once: true });
  streaming_text.set(body, text);
}

function updateReplyProgress(row, turn) {
  const marker = row.querySelector(".reply-marker");
  const limit = turn.reply_limit;
  const tokens = Math.min(limit, estimateTokens(turn.display_text));
  const percent = Math.floor(tokens * 100 / limit);
  marker.style.setProperty("--reply-fill", percent + "%");
  marker.textContent = percent + "%";
  marker.setAttribute("aria-valuenow", tokens);
  marker.setAttribute("aria-valuemin", 0);
  marker.setAttribute("aria-valuemax", limit);
  const estimate = "About " + tokens + " of " + limit + " reply tokens";
  marker.setAttribute("aria-valuetext", estimate);
  marker.title = estimate;
}

async function refreshChats() {
  chats = (await readAll("chats")).sort((a, b) =>
    Number(b.bookmarked) - Number(a.bookmarked) || b.updated_at.localeCompare(a.updated_at));
  renderList();
}

/*
    selectChat: Load the selected chat and its Markdown messages.
*/
async function selectChat(id) {
  const token = ++display_version;
  const next = await readOne("chats", id);
  if (!next) return;
  const [messages, directory] = await Promise.all([getMessages(next), readOne("directories", id)]);
  if (token !== display_version || (view !== "chats" && chat?.id !== id)) return;
  const changed = chat?.id !== id;
  if (changed) $("message").value = "";
  const selected_model = getModel(next.model_id);
  const model = selected_model && !selected_model.unavailable_reason ? selected_model : getModel(catalog.default_model);
  chat = { ...next, model_id: model.id, settings: resolveChatSettings(next.settings, model) };
  history = messages;
  workspace_files = directory?.entries ?? {};
  $("chat_title").textContent = chat.title;
  $("chat_title").title = chat.title;
  renderList();
  renderControls();
  renderMessages();
  if (changed) transcript_scroll.jumpToEnd();
}

async function createChat() {
  const next = newChat(chat?.model_id ?? catalog.default_model);
  await putRecord("chats", next);
  showView("chats");
  await refreshChats();
  await selectChat(next.id);
  toggleSidebar(false);
  $("message").focus();
}

function showView(next) {
  view = next;
  const show_chat = next === "chats" || next === "models";
  document.querySelector(".workspace").classList.toggle("analytics-active", next === "analytics");
  $("sidebar").hidden = next === "analytics";
  $("chat_header").hidden = !show_chat;
  $("folders_button").hidden = !show_chat;
  $("chat_view").hidden = !show_chat;
  $("prompt_view").hidden = next !== "prompts";
  $("analytics_view").hidden = next !== "analytics";
  $("chats_button").setAttribute("aria-pressed", next === "chats");
  $("prompts_button").setAttribute("aria-pressed", next === "prompts");
  $("analytics_button").setAttribute("aria-pressed", next === "analytics");
  $("models_button").setAttribute("aria-pressed", next === "models");
  renderList();
  if (next === "prompts") selectPrompt(prompt_id);
  if (show_chat) transcript_scroll.follow();
}

function toggleSidebar(open) {
  document.querySelector(".workspace").classList.toggle("sidebar-open", open);
  $("folders_button").setAttribute("aria-expanded", open);
  $("prompt_folders").setAttribute("aria-expanded", open);
}

function viewFromRail(next) {
  const workspace = document.querySelector(".workspace");
  toggleSidebar(next !== "analytics" && (view !== next || !workspace.classList.contains("sidebar-open")));
  showView(next);
}

async function refreshAnalytics() {
  if (view !== "analytics") return;
  const revision = ++analytics_revision;
  $("refresh_analytics").disabled = true;
  $("analytics_content").setAttribute("aria-busy", "true");
  try {
    const snapshot = await readAnalytics(catalog.models);
    if (revision !== analytics_revision || view !== "analytics") return;
    renderAnalytics(snapshot, action(deleteModel));
    renderControls();
  } finally {
    if (revision === analytics_revision) {
      $("refresh_analytics").disabled = false;
      $("analytics_content").setAttribute("aria-busy", "false");
    }
  }
}

async function refreshModelAvailability() {
  const models = catalog.models.filter((model) => !model.unavailable_reason);
  const cached = await Promise.all(models.map(async (model) => [model.id, await cachedModel(model)]));
  available.clear();
  for (const [id, hit] of cached) if (hit) available.add(id);
}

async function deleteModel(model) {
  if (deleting_model || download || generation || checking_download) return;
  if (!window.confirm("Delete the stored weights for " + model.label + "?")) return;
  deleting_model = true;
  renderControls();
  try {
    await removeStoredModel(model);
    status(model.label + " was removed from browser storage.");
  } finally {
    try {
      await refreshModelAvailability();
    } finally {
      deleting_model = false;
      renderControls();
      await refreshAnalytics();
    }
  }
}

function selectPrompt(id) {
  const entry = getPrompt(id);
  prompt_id = entry.id;
  $("prompt_title").textContent = entry.name;
  $("prompt_name").value = entry.name;
  $("prompt_body").value = entry.body;
  const read_only = entry.id === "default";
  $("prompt_name").readOnly = read_only;
  $("prompt_body").readOnly = read_only;
  $("save_prompt").hidden = read_only;
  $("delete_prompt").hidden = read_only;
  $("prompt_note").textContent = read_only ? "Built-in prompt · Read only" : "";
  renderList();
}

async function refreshPrompts() {
  prompts = [DEFAULT_PROMPT, ...(await readAll("prompts")).sort((a, b) => a.name.localeCompare(b.name))];
}

function openMenu(id, x, y) {
  chat_menu_id = id;
  const item = chats.find((entry) => entry.id === id);
  const menu = $("chat_menu");
  menu.querySelector('[data-action="bookmark"]').textContent = item?.bookmarked ? "Remove bookmark" : "Bookmark";
  menu.hidden = false;
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth)) + "px";
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight)) + "px";
  menu.firstElementChild.focus();
}

async function exportChat(id) {
  const snapshot = await readChatExport(id);
  const files = Object.entries(snapshot.directory).map(([path, content]) =>
    ["workspace/" + path + (content === null ? "/" : ""), content ?? ""]);
  const zip = createZip([["chat.json", JSON.stringify(snapshot.chat, null, 2) + "\n"], ...snapshot.messages, ["workspace/", ""], ...files]);
  const url = URL.createObjectURL(zip);
  const link = document.createElement("a");
  link.href = url;
  link.download = "quickllm-" + id + ".zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  status("Chat exported.");
}

async function handleMenu(command) {
  const id = chat_menu_id;
  const target = chats.find((entry) => entry.id === id);
  $("chat_menu").hidden = true;
  if (!target) return;
  if (command === "export") return exportChat(id);
  if (command === "rename") {
    const name = window.prompt("Chat name", target.title)?.trim().slice(0, 80);
    if (name) await updateChat(id, (entry) => ({ ...entry, title: name, title_source: "manual" }));
  } else if (command === "bookmark") {
    await updateChat(id, (entry) => ({ ...entry, bookmarked: !entry.bookmarked }));
  } else if (command === "delete") {
    if (generation?.chat_id === id) throw new Error("Stop the current reply before deleting this chat.");
    if (!window.confirm("Delete this chat and its files?")) return;
    await deleteChat(id);
    await refreshChats();
    if (chat.id === id) {
      if (chats.length) await selectChat(chats[0].id);
      else await createChat();
    }
    return;
  }
  await refreshChats();
  if (chat.id === id) await selectChat(id);
}

function confirmDownload(model, warnings) {
  const dialog = $("download_warning");
  $("download_warning_model").textContent = "Download " + model.label + " (" + formatSize(model.bytes) + ")?";
  $("download_warning_reasons").replaceChildren(...warnings.map((warning) => {
    const item = document.createElement("li");
    item.textContent = warning;
    return item;
  }));
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "download"), { once: true });
    dialog.showModal();
  });
}

async function handleDownload() {
  const model = getModel(chat.model_id);
  if (!model || model.unavailable_reason || checking_download || deleting_model) return;
  if (download?.model.id === model.id) {
    $("download_panel").hidden = !$("download_panel").hidden;
    return;
  }
  if (available.has(model.id)) {
    status(model.label + " is cached on this device.");
    return;
  }
  if (download) throw new Error("Finish or cancel the current model download first.");
  const current_id = chat.id;
  checking_download = true;
  try {
    const warnings = await getDownloadWarnings(model);
    if (chat.id !== current_id || chat.model_id !== model.id) return;
    if (warnings.length && !await confirmDownload(model, warnings)) {
      status("Download cancelled.");
      return;
    }
  } finally {
    checking_download = false;
  }
  const controller = new AbortController();
  download = { model, controller, loaded: 0, total: 0, rate: 0 };
  renderControls();
  $("download_panel").hidden = false;
  status("Downloading " + model.label + "…");
  try {
    await downloadModel(model, controller.signal, (progress) => {
      Object.assign(download, progress);
      renderControls();
    });
    available.add(model.id);
    status(model.label + " is downloaded.");
  } catch (error) {
    status(controller.signal.aborted ? "Download cancelled." : "Download failed. " + error.message);
  } finally {
    download = undefined;
    renderControls();
    await refreshAnalytics();
  }
}

/*
    sendMessage: Store the user turn, stream a local reply, and finalize its Markdown.
*/
async function sendMessage() {
  const markdown = $("message").value.trim();
  if (!markdown || generation || deleting_model) return;
  if (!gpu_label) {
    status(WEBGPU_UNAVAILABLE);
    return;
  }
  if (!available.has(chat.model_id)) {
    status("Download the selected model before sending a message.");
    return;
  }
  const current = chat;
  const first = !current.messages.some((entry) => entry.role === "user");
  const controller = new AbortController();
  const turn = {
    chat_id: current.id, model_id: current.model_id, controller,
    text: "", display_text: "", calls: [], reply_limit: current.settings.max_tokens,
  };
  const model = getModel(current.model_id);
  let saved = false;
  let reply;
  let started_at;
  let elapsed_ms;
  let generated_tokens = 0;
  let decode_ms = 0;
  const animator = animateReply(turn, () => {
    if (chat.id === current.id && generation === turn) renderTurn();
  });
  generation = turn;
  $("message").value = "";
  renderControls();
  status("Starting reply…", false);
  try {
    await appendMessage(current.id, "user", markdown);
    saved = true;
    if (first) await refreshChats();
    const latest = await readOne("chats", current.id);
    const messages = await getMessages(latest);
    if (chat.id === current.id) {
      await selectChat(current.id);
      transcript_scroll.resume();
    }
    const prompt = getPrompt(current.settings.prompt_id);
    started_at = performance.now();
    reply = await generate({
      model, chat: current, messages: buildMessages(prompt.body, messages, current.settings.tools && model.tools),
      signal: controller.signal,
      on_budget(limit) { turn.reply_limit = limit; },
      on_stats(stats) {
        if (stats?.generatedTokens > 0 && stats.decodeMs > 0) {
          generated_tokens += stats.generatedTokens;
          decode_ms += stats.decodeMs;
        }
      },
      on_load(progress) {
        turn.loading = progress;
        animator.redraw();
      },
      on_text(text) {
        if (!turn.text && text) status("Generating…", false);
        turn.text = text;
        animator.redraw();
      },
      on_tool(trace) {
        if (trace.state === "running") {
          turn.calls.push({ id: crypto.randomUUID(), before: turn.text, trace });
          turn.text = "";
          turn.display_text = "";
          status("Executing tool call: " + trace.name, false);
          if (chat.id === current.id && generation === turn) renderTurn();
        }
        animator.redraw();
      },
    });
    elapsed_ms = performance.now() - started_at;
    turn.text = reply.text;
    await animator.finish();
  } catch (error) {
    if (started_at !== undefined) elapsed_ms ??= performance.now() - started_at;
    const stopped = controller.signal.aborted;
    const detail = stopped ? "You stopped the reply before it finished." : error?.message || String(error);
    if (saved) {
      reply = { text: turn.text, state: stopped ? "stopped" : "error", detail };
    } else {
      if (chat.id === current.id && !$("message").value) $("message").value = markdown;
      status(detail);
    }
  } finally {
    try {
      if (reply) {
        const metrics = elapsed_ms === undefined ? undefined : { elapsed_ms };
        if (metrics && decode_ms > 0) metrics.tokens_per_second = generated_tokens * 1000 / decode_ms;
        const files = new Map();
        const calls = turn.calls.map(({ trace, ...call }) => {
          const { output_files, removed_file, ...saved_trace } = trace;
          if (removed_file) files.delete(removed_file);
          for (const file of output_files ?? []) files.set(file.path, file);
          return { ...call, trace: saved_trace };
        });
        const reply_id = await appendMessage(current.id, "assistant", reply.text, reply.state, model.id,
          reply.detail, calls, metrics, [...files.values()]);
        const live = $("messages").querySelector("[data-live=assistant]");
        if (live?.dataset.replyId === current.id) live.dataset.replyId = reply_id;
        status(reply.state === "complete" ? "Ready." : reply.detail, false);
      }
    } finally {
      animator.cancel();
      generation = undefined;
      await refreshChats();
      if (chat.id === current.id) await selectChat(current.id);
      else renderControls();
      await refreshAnalytics();
    }
  }
}

function openSettings() {
  settings_chat_id = chat.id;
  const fields = $("settings_form").elements;
  fields.prompt_id.replaceChildren();
  for (const entry of prompts) addOption(fields.prompt_id, entry.id, entry.name);
  for (const name of ["prompt_id", ...GENERATION_FIELDS]) {
    fields[name].value = chat.settings[name];
  }
  fields.tools.checked = chat.settings.tools;
  const model = getModel(chat.model_id);
  $("tool_capability").hidden = Boolean(model?.tools);
  $("tool_capability").textContent = model?.tools_note ?? "Tool calling is unavailable for the selected model.";
  $("settings").showModal();
}

function bindEvents() {
  $("chats_button").onclick = () => viewFromRail("chats");
  $("models_button").onclick = () => viewFromRail("models");
  $("model_repo_form").onsubmit = addHubModel;
  $("model_repo").oninput = resetHubLookup;
  $("model_variant").onchange = updateHubVariant;
  $("prompts_button").onclick = () => viewFromRail("prompts");
  $("analytics_button").onclick = action(async () => {
    viewFromRail("analytics");
    await refreshAnalytics();
  });
  $("refresh_analytics").onclick = action(refreshAnalytics);
  for (const id of ["folders_button", "prompt_folders"]) {
    $(id).onclick = () => toggleSidebar(!document.querySelector(".workspace").classList.contains("sidebar-open"));
  }
  $("add_button").onclick = action(createChat);
  $("add_prompt").onclick = action(async () => {
    let number = 1;
    let name;
    do name = "prompt-" + number++ + ".md";
    while (prompts.some((entry) => entry.name === name));
    const next = { id: crypto.randomUUID(), name, body: "You are a helpful assistant." };
    await putRecord("prompts", next);
    await refreshPrompts();
    selectPrompt(next.id);
    toggleSidebar(false);
    $("prompt_name").focus();
    $("prompt_name").select();
  });
  $("prompt_editor").onsubmit = action(async (event) => {
    if (prompt_id === "default") return;
    const entered = $("prompt_name").value.trim();
    if (!entered || /[\/\\\x00-\x1f]/.test(entered)) throw new Error("Enter a valid prompt filename.");
    const name = /\.md$/i.test(entered) ? entered : entered + ".md";
    if (prompts.some((entry) => entry.id !== prompt_id && entry.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("A prompt with that filename already exists.");
    }
    await putRecord("prompts", { id: prompt_id, name, body: $("prompt_body").value });
    await refreshPrompts();
    selectPrompt(prompt_id);
    status("System prompt saved.");
  });
  $("delete_prompt").onclick = action(async () => {
    if (prompt_id === "default" || !window.confirm("Delete this prompt? Assigned chats will use default.md.")) return;
    await removePrompt(prompt_id);
    await refreshChats();
    await refreshPrompts();
    await selectChat(chat.id);
    selectPrompt("default");
    status("System prompt deleted.");
  });
  $("chat_menu").onclick = action((event) => {
    const command = event.target.closest("button")?.dataset.action;
    if (command) return handleMenu(command);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!$("chat_menu").contains(event.target)) $("chat_menu").hidden = true;
    if (!$("context_button").parentElement.contains(event.target)) $("context_panel").hidden = true;
    if (!$("download_button").parentElement.contains(event.target)) $("download_panel").hidden = true;
    if (!$("model").parentElement.contains(event.target) && !$("model_options").hidden) closeModelOptions();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      $("chat_menu").hidden = $("context_panel").hidden = $("download_panel").hidden = true;
    }
  });
  $("context_button").onclick = () => {
    $("context_panel").hidden = !$("context_panel").hidden;
    if (!$("context_panel").hidden) renderContext();
  };
  $("memory_budget_form").onsubmit = (event) => {
    event.preventDefault();
    const gib = $("memory_budget_input").valueAsNumber;
    memory_budget = Number.isFinite(gib) && gib >= .1 ? gib : undefined;
    try {
      if (memory_budget === undefined) window.localStorage.removeItem(MEMORY_BUDGET_KEY);
      else window.localStorage.setItem(MEMORY_BUDGET_KEY, String(memory_budget));
    } catch {
      // Keep the session value if persistence is unavailable.
    }
    renderContext();
  };
  $("download_button").onclick = action(handleDownload);
  $("cancel_download").onclick = () => download?.controller.abort();
  $("settings_button").onclick = openSettings;
  $("close_settings").onclick = () => $("settings").close();
  $("settings_form").onsubmit = action(async (event) => {
    const fields = event.target.elements;
    const values = GENERATION_FIELDS.map((name) => [name, fields[name].valueAsNumber]);
    const prompt_id = fields.prompt_id.value;
    const tools = fields.tools.checked;
    await updateChat(settings_chat_id, (entry) => {
      const selected = getModel(entry.model_id);
      const model = selected && !selected.unavailable_reason ? selected : getModel(catalog.default_model);
      const defaults = resolveChatSettings(undefined, model);
      const generation = Object.fromEntries(values.filter(([name, value]) => value !== defaults[name]));
      return { ...entry, settings: { prompt_id, tools, generation } };
    });
    $("settings").close();
    await selectChat(settings_chat_id);
    status("Chat settings saved.");
  });
  $("model").onclick = () => {
    if ($("model_options").hidden) openModelOptions();
    else closeModelOptions();
  };
  $("model").onkeydown = (event) => {
    handleModelKeys(event)?.catch((error) => status(error.message));
  };
  $("model").onblur = closeModelOptions;
  $("model_options").onmousedown = (event) => event.preventDefault();
  $("model_options").onclick = action((event) => chooseModelOption(event.target.closest('[role="option"]')));
  $("composer").onsubmit = action(sendMessage);
  for (const form of [$("composer"), $("settings_form"), $("prompt_editor")]) {
    form.addEventListener("submit", (event) => event.preventDefault());
  }
  $("message").onkeydown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("composer").requestSubmit();
    }
  };
  $("stop").onclick = () => {
    generation?.controller.abort();
    $("stop").disabled = true;
    status("Stopping…", false);
    renderTurn();
  };
}

async function boot() {
  if (!isSecureContext) throw new Error("Open QuickLLM on localhost or HTTPS to use browser storage.");
  const prompt_response = await fetch("./default.md");
  if (!prompt_response.ok) throw new Error("The built-in system prompt could not be loaded.");
  DEFAULT_PROMPT.body = (await prompt_response.text()).trim();
  const service_worker = navigator.serviceWorker?.register("./sw.js").catch(() => undefined);
  [catalog, gpu_label] = await Promise.all([
    loadModelCatalog(), detectGpu(),
    refreshPrompts(), refreshChats(),
  ]);
  const device = $("device");
  device.textContent = gpu_label ?? "No WebGPU";
  device.title = gpu_label ?? WEBGPU_UNAVAILABLE;
  device.hidden = false;
  restoreMemoryBudget();
  await refreshModelAvailability();
  fillModelOptions();
  if (chats.length) await selectChat(chats[0].id);
  else await createChat();
  if (service_worker) void service_worker;
  bindEvents();
  status(gpu_label ? "Ready." : WEBGPU_UNAVAILABLE, false);
}

action(boot)();
