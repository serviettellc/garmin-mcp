/**
 * Turn a Garmin payload into text a model can afford to read: drop nulls, and
 * when the result is still too large, thin out the biggest arrays (evenly
 * sampled, so a day-long series keeps its shape) and say exactly what was cut.
 */

export const DEFAULT_MAX_CHARS = 60_000;
const MIN_ITEMS_KEPT = 12;

interface Reduction {
  path: string;
  kept: number;
  of: number;
}

export function renderResult(value: unknown, maxChars = DEFAULT_MAX_CHARS): string {
  let current = pruneNulls(value);
  let text = JSON.stringify(current) ?? "null";
  if (text.length <= maxChars) return text;

  const reductions = new Map<string, Reduction>();
  for (let pass = 0; pass < 5 && text.length > maxChars; pass++) {
    const ratio = Math.max(0.05, (maxChars / text.length) * 0.85);
    // Only arrays big enough to matter are thinned; small lists stay intact.
    const threshold = Math.max(400, Math.floor(maxChars / 25));
    const before = text.length;
    current = thin(current, ratio, threshold, "$", reductions);
    text = JSON.stringify(annotate(current, reductions)) ?? "null";
    if (text.length >= before) break;
  }
  if (text.length <= maxChars) return text;

  // Nothing left to thin (one enormous string, or a very wide object).
  const note =
    "Result was too large and has been cut off mid-way; it is not valid JSON. Ask for a narrower date range, fewer items, or a more specific tool.";
  return JSON.stringify({ _truncated: note, partial: text.slice(0, Math.max(0, maxChars - note.length - 80)) });
}

export function pruneNulls(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : (pruneNulls(item) ?? null)));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const pruned = pruneNulls(item);
      if (pruned !== undefined) out[key] = pruned;
    }
    return out;
  }
  return value;
}

function thin(value: unknown, ratio: number, threshold: number, path: string, reductions: Map<string, Reduction>): unknown {
  if (Array.isArray(value)) {
    let items: unknown[] = value;
    if (items.length > MIN_ITEMS_KEPT && (JSON.stringify(items)?.length ?? 0) > threshold) {
      const keep = Math.max(MIN_ITEMS_KEPT, Math.floor(items.length * ratio));
      if (keep < items.length) {
        const sampled: unknown[] = [];
        const step = (items.length - 1) / (keep - 1);
        for (let i = 0; i < keep; i++) sampled.push(items[Math.round(i * step)]);
        const previous = reductions.get(path);
        reductions.set(path, { path, kept: keep, of: previous?.of ?? items.length });
        items = sampled;
      }
    }
    // Children share one path so a list of 500 activities yields one note, not 500.
    return items.map((item) => thin(item, ratio, threshold, `${path}[]`, reductions));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = thin(item, ratio, threshold, `${path}.${key}`, reductions);
    }
    return out;
  }
  return value;
}

function annotate(value: unknown, reductions: Map<string, Reduction>): unknown {
  if (reductions.size === 0) return value;
  const note = {
    reason: "Result was too large, so long lists were evenly sampled. Ask for a narrower range for full detail.",
    sampled: [...reductions.values()].map((r) => `${r.path}: kept ${r.kept} of ${r.of}`),
  };
  if (value && typeof value === "object" && !Array.isArray(value)) return { _truncated: note, ...(value as object) };
  return { _truncated: note, result: value };
}
