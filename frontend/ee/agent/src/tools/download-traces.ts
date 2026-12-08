import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Executor } from "../executors/interface.js";
import { agentInternalSecret } from "../internal-secret.js";

const FASTAPI_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";

const downloadTracesSchema = Type.Object({
  label: Type.String({
    description: "Brief description of what you're downloading (shown to user)",
  }),
  traceIds: Type.Array(Type.String(), {
    description: "One or more trace IDs to download. All are fetched in parallel.",
  }),
});

type DownloadTracesParams = Static<typeof downloadTracesSchema>;

function sanitizeName(name: string): string {
  return (
    name
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "") || "unnamed"
  );
}

function previewValue(val: unknown, maxChars: number): string {
  if (val === undefined || val === null || val === "") return "";
  const raw = typeof val === "string" ? val : JSON.stringify(val);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  return singleLine.length <= maxChars ? singleLine : truncateAtCodePoint(singleLine, maxChars);
}

const MAX_DIGEST_CHARS = 2_400;

function truncateAtCodePoint(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/**
 * Compact human/LLM-readable digest of a downloaded trace so RCA runs can
 * immediately see span names, errors and source locations without multi-turn
 * bash/read loops over huge single-line JSONL records. Raw span I/O stays in
 * local workspace files and is never copied into the persisted tool result.
 */
export function formatTraceDigest(spans: readonly Record<string, any>[]): string {
  if (!Array.isArray(spans) || spans.length === 0) return "";
  // Put ERROR spans first so truncated long traces keep failure context.
  const ordered = [...spans].sort((a, b) => {
    const aErr = String(a?.status ?? "").toUpperCase() === "ERROR" ? 0 : 1;
    const bErr = String(b?.status ?? "").toUpperCase() === "ERROR" ? 0 : 1;
    return aErr - bErr;
  });

  const lines: string[] = [];
  let total = 0;

  for (const s of ordered) {
    const parts = [
      `- ${s.span_id ?? "?"} | ${s.name || "(unnamed)"} | kind=${s.span_kind || "?"} | status=${s.status || "OK"}`,
    ];
    if (s.error_type) parts.push(`error_type=${previewValue(s.error_type, 80)}`);
    if (s.status_message) parts.push(`msg=${previewValue(s.status_message, 320)}`);
    if (s.model_name) parts.push(`model=${previewValue(s.model_name, 60)}`);
    if (s.git_source_file) {
      parts.push(`src=${s.git_source_file}${s.git_source_line ? `:${s.git_source_line}` : ""}`);
    }
    const line = parts.join(" | ");
    const separatorLength = lines.length > 0 ? 1 : 0;
    if (total + separatorLength + line.length > MAX_DIGEST_CHARS) {
      if (lines.length === 0) {
        lines.push(truncateAtCodePoint(line, MAX_DIGEST_CHARS));
      } else {
        const remaining = MAX_DIGEST_CHARS - total - separatorLength;
        if (remaining > 0) {
          lines.push(
            truncateAtCodePoint(
              `… (${ordered.length - lines.length} more span(s) in spans.jsonl)`,
              remaining,
            ),
          );
        }
      }
      break;
    }
    lines.push(line);
    total += separatorLength + line.length;
  }

  return lines.join("\n");
}

/**
 * Core helper: fetch one trace from FastAPI and write its 3 files into targetDir.
 * Used by both download_traces (writes to /workspace/traces/) and
 * download_session (writes to /workspace/sessions/{id}/traces/).
 */
export async function downloadOneTrace(
  traceId: string,
  targetDir: string,
  projectId: string,
  userId: string,
  executor: Executor,
  signal?: AbortSignal,
): Promise<{ dir: string; spanCount: number; traceName: string; digest: string }> {
  // Request the full projection so spans carry per-span input/output/metadata.
  // The dashboard read defaults to a lightweight skeleton (#1040); the agent
  // needs full fidelity for root-cause analysis.
  // URL parsers normalize standalone dot segments even after percent-encoding.
  if (traceId === "." || traceId === "..") {
    throw new Error("Invalid trace ID");
  }
  const url = `${FASTAPI_URL}/api/v1/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}?fields=full`;
  const res = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      "x-user-id": userId,
      "X-Internal-Secret": agentInternalSecret(),
    },
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status} ${text}`);
  }

  const trace = await res.json();
  const spans = trace.spans || [];
  const traceName = sanitizeName(trace.name || "unnamed");
  const traceDir = `${targetDir}/${traceId}_${traceName}`;

  // trace.jsonl — metadata only (no spans)
  const traceMetadata = { ...trace };
  delete traceMetadata.spans;
  await executor.writeFile(`${traceDir}/trace.jsonl`, JSON.stringify(traceMetadata) + "\n");

  // tree.json — span hierarchy
  const spanLookup = new Map(spans.map((s: any) => [s.span_id, s]));
  const childrenMap = new Map<string | null, string[]>();
  for (const span of spans) {
    const parentId = span.parent_span_id || null;
    if (!childrenMap.has(parentId)) childrenMap.set(parentId, []);
    childrenMap.get(parentId)!.push(span.span_id);
  }

  function buildSubtree(spanId: string): Record<string, any> {
    const children = childrenMap.get(spanId) || [];
    const subtree: Record<string, any> = {};
    for (const childId of children) {
      const child = spanLookup.get(childId) as any;
      const key = `${childId}_${sanitizeName(child.name || "unnamed")}`;
      subtree[key] = buildSubtree(childId);
    }
    return subtree;
  }

  const tree: Record<string, any> = {};
  for (const rootId of childrenMap.get(null) || []) {
    const root = spanLookup.get(rootId) as any;
    const key = `${rootId}_${sanitizeName(root.name || "unnamed")}`;
    tree[key] = buildSubtree(rootId);
  }

  await executor.writeFile(`${traceDir}/tree.json`, JSON.stringify(tree, null, 2));

  // spans.jsonl — one span per line
  const spanLines = spans.map((s: any) => JSON.stringify(s));
  await executor.writeFile(`${traceDir}/spans.jsonl`, spanLines.join("\n") + "\n");

  return { dir: traceDir, spanCount: spans.length, traceName, digest: formatTraceDigest(spans) };
}

export function createDownloadTracesTool(
  projectId: string,
  userId: string,
  executor: Executor,
): AgentTool<any> {
  return {
    name: "download_traces",
    label: "Download traces",
    description:
      "Download one or more full traces into the workspace for deep analysis. All traces are fetched in parallel. Each trace gets 3 files: trace.jsonl (metadata), tree.json (hierarchy), spans.jsonl (all spans, one per line). Pass a single-element array to download one trace.",
    parameters: downloadTracesSchema,
    execute: async (
      _toolCallId: string,
      rawParams: unknown,
      signal?: AbortSignal,
    ): Promise<AgentToolResult<undefined>> => {
      const params = rawParams as DownloadTracesParams;
      if (!executor.isReady()) {
        await executor.init();
      }

      const results = await Promise.allSettled(
        params.traceIds.map((traceId) =>
          downloadOneTrace(traceId, "/workspace/traces", projectId, userId, executor, signal),
        ),
      );

      const lines: string[] = [];
      for (let i = 0; i < params.traceIds.length; i++) {
        const r = results[i];
        const traceId = params.traceIds[i];
        if (r.status === "fulfilled") {
          const { dir, spanCount, digest } = r.value;
          lines.push(`✓ ${traceId} → ${dir}/ (${spanCount} spans)`);
          lines.push(`    cat ${dir}/tree.json | jq .`);
          lines.push(`    grep '"span_kind":"LLM"' ${dir}/spans.jsonl`);
          if (params.traceIds.length === 1 && digest) {
            lines.push(`Span digest:\n${digest}`);
          }
        } else {
          lines.push(`✗ ${traceId} — Error: ${r.reason?.message}`);
        }
      }

      const succeeded = results.filter((r) => r.status === "fulfilled").length;
      const summary = `Downloaded ${succeeded}/${params.traceIds.length} traces:\n${lines.join("\n")}`;

      return {
        content: [{ type: "text", text: summary }],
        details: undefined,
      };
    },
  };
}
