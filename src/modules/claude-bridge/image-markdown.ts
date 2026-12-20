import path from "node:path";
import { pathToFileURL } from "node:url";

// Consume whole links and code spans so a command or a remote URL containing
// "/tmp/" never becomes a local image. Only an exact path can name a preview.
const link =
  /(?<![\\!])(!?\[[^[\]\n]*\])\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\n]*\))+))(\s+"[^"\n]*")?\s*\)/;
const span = /(?<![\\`])(?<ticks>`+)([^`\n]+)\k<ticks>(?!`)/;
const bare = /(?<![\w./:-])\/tmp\/[^\s`<>()，。；、]+?(?=[.,;:]?(?:\s|$)|[，。；、)])/;
const inline = new RegExp([link.source, span.source, bare.source].join("|"), "gu");

function lookup(source: string, images: ReadonlyMap<string, string>) {
  const guest = source.replace(/^file:\/\/(?=\/tmp\/)/, "");
  if (!guest.startsWith("/tmp/")) return;
  if (images.has(guest)) return guest;
  try {
    const decoded = decodeURIComponent(guest);
    if (images.has(decoded)) return decoded;
  } catch {
    // A literal percent sign is legal in a filename.
  }
}

export function previewMarkdown(text: string, images: ReadonlyMap<string, string>) {
  if (!images.size || !text.includes("/tmp/")) return text;
  const linked = new Map<string, string>();
  const embedded = new Set<string>();
  let fence = "";
  const body = text.replace(/[^\r\n]+/g, (line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    if (/^(?: {4}|\t)/.test(line)) return line;
    return line.replace(inline, (match, label, angle, destination, title, ticks, code) => {
      const source = lookup(ticks ? code : (angle ?? destination ?? match), images);
      if (!source) return match;
      const url = pathToFileURL(images.get(source)!).href.replaceAll("(", "%28").replaceAll(")", "%29");
      const name = path.posix.basename(source).replace(/[[\]`*_]/g, "\\$&");
      if (label?.startsWith("!")) embedded.add(source);
      else linked.set(source, "![" + name + "](" + url + ")");
      return (label ?? "[" + name + "]") + "(" + url + (title ?? "") + ")";
    });
  });
  const previews = [...linked].filter(([source]) => !embedded.has(source)).map(([, image]) => image);
  return [body, ...previews].join("\n\n");
}
