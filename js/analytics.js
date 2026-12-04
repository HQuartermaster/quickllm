/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    analytics.js
    Browser storage breakdown and model management view.
*/

import { formatSize, listStoredModels } from "./models.js";
import { readWorkspaceStats } from "./storage.js";

export async function readAnalytics(models) {
  const [stored_models, workspace, estimate] = await Promise.all([
    listStoredModels(models),
    readWorkspaceStats(),
    navigator.storage?.estimate?.().catch(() => undefined),
  ]);
  return { stored_models, workspace, estimate };
}

function fillMetrics(list, metrics) {
  list.replaceChildren();
  for (const [label, value] of metrics) {
    const term = document.createElement("dt");
    const item = document.createElement("dd");
    term.textContent = label;
    item.textContent = value;
    list.append(term, item);
  }
}

function formatModelSize(model) {
  if (model.unknown_size) return model.bytes ? "At least " + formatSize(model.bytes) : "Size unavailable";
  return (model.estimated ? "About " : "") + formatSize(model.bytes);
}

/*
    renderAnalytics: Show browser usage estimates alongside the model inventory.
*/
export function renderAnalytics({ stored_models, workspace, estimate }, on_remove) {
  const model_total = stored_models.reduce((total, item) => total + item.bytes, 0);
  const usage = Number.isFinite(estimate?.usage) ? Math.max(estimate.usage, model_total) : undefined;
  const other = usage === undefined ? undefined : usage - model_total;
  const quota = Number.isFinite(estimate?.quota) ? formatSize(estimate.quota) : undefined;
  const chart = document.getElementById("storage_chart");
  chart.hidden = usage === undefined;
  const reported_models = {
    bytes: model_total,
    estimated: stored_models.some((model) => model.estimated),
    unknown_size: stored_models.some((model) => model.unknown_size),
  };
  chart.style.setProperty("--model-share", (usage ? model_total / usage * 100 : 0) + "%");
  document.getElementById("storage_usage").textContent = usage === undefined
    ? "Site usage unavailable"
    : formatSize(usage) + (quota ? " used of " + quota : " used");
  fillMetrics(document.getElementById("storage_legend"), [
    ["Chat model weights", formatModelSize(reported_models)],
    ["Other site data", other === undefined ? "Unavailable" : "About " + formatSize(other)],
  ]);
  document.getElementById("stored_models_empty").hidden = stored_models.length > 0;
  document.getElementById("stored_models").replaceChildren(...stored_models.map((model) => {
    const row = document.createElement("li");
    row.className = "stored-model";
    const details = document.createElement("div");
    const label = document.createElement("strong");
    label.textContent = model.label;
    const size = document.createElement("p");
    size.className = "muted";
    size.textContent = formatModelSize(model);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.dataset.deleteModel = "";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", "Delete " + model.label);
    remove.onclick = () => on_remove(model);
    details.append(label, size);
    row.append(details, remove);
    return row;
  }));
  fillMetrics(document.getElementById("workspace_metrics"), [
    ["Chats", workspace.chats.toLocaleString()],
    ["Messages", workspace.messages.toLocaleString()],
    ["Workspace files", workspace.files.toLocaleString()],
    ["Custom prompts", workspace.prompts.toLocaleString()],
  ]);
}
