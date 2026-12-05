/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    python-worker.js
    Python execution inside an opaque-origin worker.
*/

const PLOT_LIMIT = 3;
const PLOT_DIR = "/quickllm-plots";
const PLOT_BACKEND = "quickllm_plot_backend";
const PLOT_BACKEND_CODE = `
from base64 import b64encode
from io import BytesIO
from pathlib import Path
from matplotlib.backend_bases import FigureManagerBase
from matplotlib.backends.backend_agg import FigureCanvasAgg

_saved = 0

class FigureManager(FigureManagerBase):
    def show(self):
        global _saved
        if _saved >= ${PLOT_LIMIT}:
            print("QuickLLM displays up to ${PLOT_LIMIT} plots per Python call.")
            return
        figure = self.canvas.figure
        dpi = min(figure.dpi, 1200 / max(figure.get_size_inches()))
        with BytesIO() as buffer:
            figure.savefig(buffer, format="png", dpi=dpi)
            if buffer.tell() > 512 * 1024:
                print("QuickLLM skipped a plot that exceeded 512 KiB.")
                return
            Path("${PLOT_DIR}", str(_saved)).write_bytes(b64encode(buffer.getvalue()))
        _saved += 1

class FigureCanvas(FigureCanvasAgg):
    manager_class = FigureManager
`;

function collectOutputFiles(fs, inputs, limits, capture) {
  const root = fs.analyzePath("/chat", true).object;
  if (!root || !fs.isDir(root.mode)) return [];
  const original = new Map(inputs);
  const encoder = new TextEncoder();
  const directories = [""];
  const outputs = [];
  let total_bytes = 0;
  let skipped = false;
  while (directories.length) {
    const directory = directories.pop();
    for (const name of fs.readdir("/chat/" + directory).sort()) {
      if (name === "." || name === "..") continue;
      const path = directory + name;
      if (path.length > 240 || /[\x00-\x1f:*?"<>|\\]/.test(name)) {
        skipped = true;
        continue;
      }
      const absolute = "/chat/" + path;
      const stat = fs.lstat(absolute);
      if (fs.isDir(stat.mode)) {
        directories.push(path + "/");
      } else if (fs.isFile(stat.mode)) {
        const input = original.get(path);
        const before = typeof input === "string" ? encoder.encode(input) : undefined;
        if (before?.length === stat.size && fs.readFile(absolute).every((value, index) => value === before[index])) continue;
        if (total_bytes + stat.size > limits.bytes || outputs.length >= limits.count) {
          skipped = true;
          continue;
        }
        outputs.push({ path, blob: new Blob([fs.readFile(absolute)]) });
        total_bytes += stat.size;
      }
    }
  }
  if (skipped) {
    const mib = limits.bytes / (1024 * 1024);
    capture("Some Python files could not be attached. Use valid paths and keep output within " + limits.count + " files and " + mib + " MiB per call.");
  }
  return outputs;
}

self.onmessage = async ({ data: { assets, packages, code, files, output_limits } }) => {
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
  let python;
  let output_files = [];
  try {
    self.importScripts(runtime_url + "pyodide.js");
    python = await self.loadPyodide({
      indexURL: runtime_url, jsglobals: Object.create(null), stdout: capture, stderr: capture,
      packages, env: { MPLBACKEND: "module://" + PLOT_BACKEND },
      fsInit(fs, { sitePackages }) {
        fs.mkdir(PLOT_DIR);
        fs.writeFile(sitePackages + "/" + PLOT_BACKEND + ".py", PLOT_BACKEND_CODE);
      },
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
    output_files = collectOutputFiles(python.FS, files, output_limits, capture);
  } catch (error) {
    capture(String(error.message || error));
  } finally {
    const plots = [];
    for (let index = 0; python && index < PLOT_LIMIT; index++) {
      const path = PLOT_DIR + "/" + index;
      const node = python.FS.analyzePath(path, true).object;
      if (node && python.FS.isFile(node.mode) && python.FS.stat(path).size <= 699_052) {
        plots.push(python.FS.readFile(path, { encoding: "utf8" }));
      }
    }
    send({ result: output || "(no output)", plots, output_files });
    for (const url of urls) URL.revokeObjectURL(url);
  }
};
