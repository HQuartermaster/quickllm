/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    python-worker.js
    Python execution inside an opaque-origin worker.
*/

self.onmessage = async ({ data: { assets, code, files } }) => {
  const blobs = Object.fromEntries(assets);
  const runtime_url = "https://quickllm.invalid/";
  const importScriptsFromUrl = self.importScripts.bind(self);
  const urls = [];
  const send = self.postMessage.bind(self);
  self.importScripts = (...sources) => {
    const local = sources.map((source) => {
      const asset = blobs[String(source).split("/").at(-1)];
      if (!asset) throw new Error("Unknown Python runtime asset.");
      const url = URL.createObjectURL(new Blob([asset], { type: "text/javascript" }));
      urls.push(url);
      return url;
    });
    importScriptsFromUrl(...local);
  };
  self.fetch = async (request) => {
    const path = typeof request === "string" ? request : request.url ?? String(request);
    const asset = blobs[path.split("/").at(-1)];
    if (!path.startsWith(runtime_url) || !asset) throw new Error("Python networking is unavailable.");
    const headers = path.endsWith(".wasm") ? { "content-type": "application/wasm" } : {};
    return new Response(asset, { headers });
  };
  let output = "";
  function capture(text) {
    if (output.length < 12_000) output = (output + text + "\n").slice(0, 12_000);
  }
  try {
    self.importScripts(runtime_url + "pyodide.js");
    const python = await self.loadPyodide({
      indexURL: runtime_url, jsglobals: Object.create(null), stdout: capture, stderr: capture,
    });
    python.FS.mkdir("/chat");
    for (const [path, contents] of files) {
      if (contents === null) python.FS.mkdirTree("/chat/" + path);
    }
    for (const [path, contents] of files) {
      if (contents !== null) python.FS.writeFile("/chat/" + path, contents, { encoding: "utf8" });
    }
    python.FS.chdir("/chat");
    await python.runPythonAsync(code + "\n");
    send({ result: output || "(no output)" });
  } catch (error) {
    send({ result: (output + String(error.message || error)).slice(0, 12_000) });
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
};
