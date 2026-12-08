import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getFileStamp } from "../../src/core/fs-utils.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(THIS_DIR, "ui");

const SCRIPT_PARTS = ["sidecar-bridge.js", "i18n.js", "format.js", "spectrum.js", "app.js"];
const ALL_ASSETS = ["index.html", "styles.css", ...SCRIPT_PARTS];

let cachedStamp = "";
let cachedHtml = "";

function readUiAsset(filename) {
  return fs.readFileSync(path.join(UI_DIR, filename), "utf8");
}

export function buildBundledIndexHtml() {
  const stamp = ALL_ASSETS.map((f) => getFileStamp(path.join(UI_DIR, f))).join("|");
  if (stamp && stamp === cachedStamp && cachedHtml) {
    return cachedHtml;
  }

  const html = readUiAsset("index.html");
  const css = readUiAsset("styles.css");
  const js = SCRIPT_PARTS.map((f) => readUiAsset(f)).join("\n\n");
  const bundled = html
    .replace("<!-- INLINE_STYLES -->", () => `<style>\n${css}\n</style>`)
    .replace("<!-- INLINE_SCRIPT -->", () => `<script>\n${js}\n</script>`);

  cachedStamp = stamp;
  cachedHtml = bundled;
  return bundled;
}
