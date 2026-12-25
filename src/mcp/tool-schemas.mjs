export const TOOLS = [
  {
    name: "batch_search",
    description: "Batch file or read-only git searches (pass cwd, max 12 queries). Omit maxChars by default to avoid host truncation.",
    inputSchema: {
      type: "object",
      required: ["queries"],
      properties: {
        cwd: { type: "string" },
        maxChars: { type: "integer", minimum: 512, maximum: 16000 },
        queries: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["type", "pattern"],
            properties: {
              type: { type: "string", enum: ["text", "regex", "glob", "git"] },
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
              fileType: { type: "string" },
              caseSensitive: { type: "boolean" },
              contextLines: { type: "integer", minimum: 0, maximum: 5 },
              multiline: { type: "boolean" },
              maxResults: { type: "integer", minimum: 1, maximum: 200 },
              outputMode: { type: "string", enum: ["content", "files_with_matches", "count"] }
            }
          }
        }
      }
    }
  },
  {
    name: "read_slices",
    description: "Outline files or read lineRanges like 'path:1-5,9-12' (pass cwd). Omit maxChars by default to avoid host truncation.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        maxChars: { type: "integer", minimum: 512, maximum: 16000 },
        outlines: { type: "array", maxItems: 40, items: { type: "string" } },
        lineRanges: { type: "array", maxItems: 40, items: { type: "string" } },
        slices: {
          type: "array",
          maxItems: 40,
          items: {
            type: "object",
            required: ["path", "ranges"],
            properties: {
              path: { type: "string" },
              ranges: { type: "array", items: { type: "array", items: { type: "integer" } } }
            }
          }
        }
      }
    }
  },
  {
    name: "apply_edits",
    description: "Atomic multi-file edits (pass cwd). Use an explicit empty replacement for deletion. Supports dryRun and bestEffort. Failed verify leaves edits on disk.",
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        cwd: { type: "string" },
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        verify: { type: "string" },
        verifyCwd: { type: "string" },
        maxVerifyChars: { type: "integer", minimum: 512, maximum: 7500 },
        verifyTimeoutSec: { type: "integer", minimum: 2, maximum: 170 },
        edits: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string" },
              create: { type: "string" },
              overwrite: { type: "boolean" },
              hunks: {
                type: "array",
                items: {
                  type: "object",
                  required: ["target", "replacement"],
                  properties: {
                    target: { type: "string" },
                    replacement: { type: "string" },
                    replaceAll: { type: "boolean" }
                  }
                }
              }
            }
          }
        }
      }
    }
  },
  {
    name: "run_checks",
    description: "Run independent short shell checks concurrently (pass cwd, max 12 commands). Omit maxChars by default to avoid host truncation.",
    inputSchema: {
      type: "object",
      required: ["commands"],
      properties: {
        cwd: { type: "string" },
        concurrency: { type: "integer", minimum: 1, maximum: 6 },
        maxChars: { type: "integer", minimum: 512, maximum: 16000 },
        outputMode: { type: "string", enum: ["compact", "full"] },
        timeoutSec: { type: "integer", minimum: 2, maximum: 180 },
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["command"],
            properties: {
              name: { type: "string" },
              command: { type: "string" },
              cwd: { type: "string" },
              timeoutSec: { type: "integer", minimum: 2, maximum: 180 }
            }
          }
        }
      }
    }
  }
];
