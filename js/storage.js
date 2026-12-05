/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    storage.js
    IndexedDB chat metadata, Markdown messages, prompts and directories.
*/
const DB_NAME = "quickllm";
const DEFAULT_SETTINGS = Object.freeze({
  prompt_id: "default", temperature: 0.65, top_p: 0.9, top_k: 40, max_tokens: 512, tools: true,
});
export { DEFAULT_SETTINGS };
export const GENERATION_FIELDS = ["temperature", "top_p", "top_k", "max_tokens"];

export function resolveChatSettings(saved = {}, model) {
  // Older chats stored the shared defaults alongside any manual overrides.
  const overrides = saved.generation ?? Object.fromEntries(GENERATION_FIELDS
    .filter((key) => Number.isFinite(saved[key]) && saved[key] !== DEFAULT_SETTINGS[key])
    .map((key) => [key, saved[key]]));
  return {
    ...DEFAULT_SETTINGS, ...model?.generation_defaults, ...overrides,
    prompt_id: saved.prompt_id ?? DEFAULT_SETTINGS.prompt_id,
    tools: saved.tools ?? DEFAULT_SETTINGS.tools,
  };
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      for (const store_name of ["chats", "messages", "directories", "prompts"]) {
        request.result.createObjectStore(store_name, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

let database;

/*
    transact: Run one read or a group of writes atomically.

    The callback schedules IDB requests synchronously while the transaction is active.
*/
async function transact(store_names, mode, schedule) {
  database ??= openDatabase();
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store_names, mode);
    const stores = Object.fromEntries(store_names.map((name) => [name, transaction.objectStore(name)]));
    transaction.onabort = () => reject(transaction.error ?? new Error("Storage transaction cancelled."));
    transaction.oncomplete = () => resolve(request?.result);
    const request = schedule(stores);
  });
}

export function readOne(store, id) {
  return transact([store], "readonly", (stores) => stores[store].get(id));
}

export function readAll(store) {
  return transact([store], "readonly", (stores) => stores[store].getAll());
}

export async function readWorkspaceStats() {
  const stats = {};
  await transact(["chats", "messages", "prompts", "directories"], "readonly", (stores) => {
    for (const name of ["chats", "messages", "prompts"]) {
      const request = stores[name].count();
      request.onsuccess = () => { stats[name] = request.result; };
    }
    stats.files = 0;
    const directory = stores.directories.openCursor();
    directory.onsuccess = () => {
      const cursor = directory.result;
      if (!cursor) return;
      stats.files += Object.values(cursor.value.entries ?? {}).filter((entry) => typeof entry === "string").length;
      cursor.continue();
    };
  });
  return stats;
}

export function putRecord(store, record) {
  return transact([store], "readwrite", (stores) => stores[store].put(record));
}

export async function updateDirectory(chat_id, operation) {
  let result;
  let failure;
  await transact(["chats", "directories"], "readwrite", ({ chats, directories }) => {
    const request = chats.get(chat_id);
    request.onsuccess = () => {
      if (!request.result) {
        failure = new Error("The chat directory no longer exists.");
        return;
      }
      const previous = directories.get(chat_id);
      previous.onsuccess = () => {
        const entries = new Map(Object.entries(previous.result?.entries ?? {}));
        try {
          const change = operation(entries);
          result = change.result;
          if (change.changed) directories.put({ id: chat_id, entries: Object.fromEntries(entries) });
        } catch (error) {
          failure = error;
        }
      };
    };
  });
  if (failure) throw failure;
  return result;
}

export function removePrompt(prompt_id) {
  return transact(["chats", "prompts"], "readwrite", ({ chats, prompts }) => {
    const request = chats.getAll();
    request.onsuccess = () => {
      for (const chat of request.result) {
        if (chat.settings.prompt_id === prompt_id) {
          chats.put({ ...chat, settings: { ...chat.settings, prompt_id: "default" } });
        }
      }
      prompts.delete(prompt_id);
    };
  });
}

export function newChat(model_id) {
  const id = crypto.randomUUID();
  return {
    version: 1, id, title: "New chat", title_source: "initial", bookmarked: false,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    model_id, device: "webgpu", settings: { prompt_id: DEFAULT_SETTINGS.prompt_id, tools: DEFAULT_SETTINGS.tools, generation: {} }, messages: [],
  };
}

export function appendMessage(chat_id, role, markdown, state = "complete", model_id, detail, tool_calls, reply_metrics, output_files) {
  const id = crypto.randomUUID();
  const entry = { id, role, path: "messages/" + id + ".md", state, created_at: new Date().toISOString() };
  if (role === "assistant" && model_id) entry.model_id = model_id;
  if (role === "assistant" && detail) entry.detail = detail;
  if (role === "assistant" && tool_calls?.length) entry.tool_calls = tool_calls;
  if (role === "assistant" && reply_metrics) entry.reply_metrics = reply_metrics;
  return transact(["chats", "messages"], "readwrite", ({ chats, messages }) => {
    const request = chats.get(chat_id);
    request.onsuccess = () => {
      const chat = request.result;
      if (!chat) return;
      if (role === "user" && chat.title_source === "initial" && !chat.messages.some((message) => message.role === "user")) {
        const title = Array.from(markdown.trim().replace(/\s+/g, " "));
        chat.title = title.slice(0, 60).join("") + (title.length > 60 ? "…" : "");
        chat.title_source = "prompt";
      }
      chat.messages.push(entry);
      chat.updated_at = entry.created_at;
      chats.put(chat);
      const body = { id, markdown };
      if (role === "assistant" && output_files?.length) body.output_files = output_files;
      messages.put(body);
    };
  }).then(() => id);
}

/*
    updateChat: Apply a conditional update to the latest stored chat record.
*/
export function updateChat(chat_id, update) {
  return transact(["chats"], "readwrite", ({ chats }) => {
    const request = chats.get(chat_id);
    request.onsuccess = () => {
      if (!request.result) return;
      const next = update(request.result);
      if (next) chats.put(next);
    };
  });
}

export function deleteChat(chat_id) {
  return transact(["chats", "messages", "directories"], "readwrite", ({ chats, messages, directories }) => {
    const request = chats.get(chat_id);
    request.onsuccess = () => {
      for (const entry of request.result?.messages ?? []) messages.delete(entry.id);
      directories.delete(chat_id);
      chats.delete(chat_id);
    };
  });
}

export async function getMessages(chat) {
  return Promise.all(chat.messages.map(async (entry) => {
    const body = await readOne("messages", entry.id);
    return { ...entry, markdown: body?.markdown ?? "", output_files: body?.output_files };
  }));
}

export function readChatExport(chat_id) {
  return new Promise((resolve, reject) => {
    transact(["chats", "messages", "directories"], "readonly", ({ chats, messages, directories }) => {
      const request = chats.get(chat_id);
      request.onsuccess = () => {
        const chat = request.result;
        if (!chat) {
          reject(new Error("Chat no longer exists."));
          return;
        }
        const directory = directories.get(chat_id);
        const entries = chat.messages.map((entry) => [entry, messages.get(entry.id)]);
        const transaction = chats.transaction;
        transaction.addEventListener("complete", () => resolve({
          chat,
          directory: directory.result?.entries ?? {},
          messages: entries.map(([entry, body]) => [entry.path, body.result?.markdown ?? ""]),
        }));
      };
    }).catch(reject);
  });
}
