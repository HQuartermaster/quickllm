/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    thinking.js
    Splits assistant output into Markdown and model-emitted thinking blocks.
*/

const OPEN = "<think>";
const CLOSE = "</think>";

function hidePartialTag(text, tag) {
  const start = text.lastIndexOf("<");
  const suffix = start === -1 ? "" : text.slice(start);
  return suffix && suffix.length < tag.length && tag.startsWith(suffix) ? text.slice(0, start) : text;
}

export function splitThinking(source, streaming = false) {
  const parts = [];
  const markers = /^ {0,3}(?<fence>`{3,}(?=[^`\r\n]*(?:\r?\n|$))|~{3,})[^\r\n]*|(?<!`)(?<ticks>`+)(?!`)|\\[\\<`]|<think>/gm;
  let start = 0;
  let answer = "";
  let marker;
  while ((marker = markers.exec(source))) {
    const { fence, ticks } = marker.groups;
    if (fence) {
      const end_fence = new RegExp("^ {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*(?=\\r?$)", "gm");
      end_fence.lastIndex = markers.lastIndex;
      markers.lastIndex = end_fence.exec(source) ? end_fence.lastIndex : source.length;
    } else if (ticks) {
      const end_code = new RegExp("(?<!`)`{" + ticks.length + "}(?!`)|\\r?\\n[ \\t]*\\r?\\n", "g");
      end_code.lastIndex = markers.lastIndex;
      if (end_code.exec(source)?.[0] === ticks) markers.lastIndex = end_code.lastIndex;
    } else if (marker[0] === OPEN) {
      const body_start = markers.lastIndex;
      const end = source.indexOf(CLOSE, body_start);
      const pending = end === -1;
      let text = source.slice(body_start, pending ? source.length : end);
      if (pending) text = hidePartialTag(text, CLOSE);
      markers.lastIndex = pending ? source.length : end + CLOSE.length;
      answer += source.slice(start, marker.index);
      if (text.trim() || pending) {
        if (answer.trim()) parts.push({ text: answer });
        parts.push({ text: text.replace(/^\r?\n|\r?\n$/g, ""), thinking: true, pending: streaming && pending });
        answer = "";
      }
      start = markers.lastIndex;
    }
  }
  const tail = source.slice(start);
  answer += streaming ? hidePartialTag(tail, OPEN) : tail;
  if (answer.trim()) parts.push({ text: answer });
  return parts;
}
