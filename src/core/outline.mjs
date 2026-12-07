import path from "node:path";

const CODE_SYMBOL_RES = {
  js: [
    { kind: "fn", re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/ },
    { kind: "class", re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: "iface", re: /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/ },
    { kind: "const", re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/ },
    { kind: "method", re: /^\s{2,4}(?:async\s+|static\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/ }
  ],
  py: [
    { kind: "class", re: /^\s*class\s+([A-Za-z_]\w*)/ },
    { kind: "fn", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ }
  ],
  java: [
    { kind: "class", re: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+|abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/ },
    { kind: "method", re: /^\s{2,8}(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?(?:synchronized\s+)?[\w<>[\], ?]+\s+([A-Za-z_]\w*)\s*\(/ }
  ],
  go: [
    { kind: "type", re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/ },
    { kind: "fn", re: /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)\s*\(/ }
  ],
  rust: [
    { kind: "type", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/ },
    { kind: "fn", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/ }
  ]
};

const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "return", "else", "try", "new"]);

function detectLang(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) return "js";
  if (ext === ".py") return "py";
  if ([".java", ".kt", ".cs"].includes(ext)) return "java";
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rust";
  if ([".md", ".mdx", ".markdown"].includes(ext)) return "md";
  if (ext === ".json") return "json";
  if ([".yml", ".yaml", ".toml"].includes(ext)) return "yaml";
  return "generic";
}

export function buildOutline(content, filePath = "", maxItems = 80) {
  const lines = String(content || "").split(/\r?\n/);
  const base = path.basename(filePath || "file");
  const lang = detectLang(filePath);
  const items = [];

  if (lang === "md") {
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = /^(#{1,4})\s+(.+)$/.exec(line);
      if (m) {
        const level = m[1].length;
        items.push(`L${i + 1} [h${level}] ${m[2].trim().slice(0, 80)}`);
        if (items.length >= maxItems) break;
      }
    }
  } else if (lang === "json") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s{0,4}"([^"]{1,60})"\s*:\s*(\{|\[)?/.exec(lines[i]);
      if (m) {
        const indent = lines[i].match(/^(\s*)/)[1].length;
        if (indent <= 2) {
          items.push(`L${i + 1} "${m[1]}"${m[2] ? ` ${m[2]}...` : ""}`);
          if (items.length >= maxItems) break;
        }
      }
    }
  } else if (lang === "yaml") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z0-9_.-]{1,60})\s*:/.exec(lines[i]);
      if (m) {
        items.push(`L${i + 1} ${m[1]}`);
        if (items.length >= maxItems) break;
      }
    }
  } else {
    const patterns = CODE_SYMBOL_RES[lang] || CODE_SYMBOL_RES.js;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.length > 300) continue;
      for (const { kind, re } of patterns) {
        const m = re.exec(line);
        if (m && m[1] && !CONTROL_WORDS.has(m[1])) {
          const indent = /^(\s+)/.test(line) ? "  " : "";
          items.push(`${indent}L${i + 1} [${kind}] ${m[1]}`);
          break;
        }
      }
      if (items.length >= maxItems) break;
    }
  }

  const header = `## Outline: ${base} (${lines.length} lines)`;
  if (items.length === 0) {
    return `${header}\n(no structured symbols detected; read targeted line slices)`;
  }
  return `${header}\n${items.join("\n")}`;
}
