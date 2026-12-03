import type { GarminAccount, GarminFailureCode, GarminRequest, GarminResult } from "./account";
import type { Query } from "./http";

export type { Query } from "./http";

/** A Garmin call that did not produce a usable answer. `message` is safe to show to the model. */
export class GarminError extends Error {
  constructor(
    message: string,
    /** HTTP status from Garmin, or 0 when the call never got an HTTP answer. */
    readonly status: number,
    readonly code: GarminFailureCode | "http_error" | "not_found",
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "GarminError";
  }
}

export interface RequestOptions {
  query?: Query;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Record this call in the user's change log even though it is a GET (a few Garmin GETs change data). */
  audit?: boolean;
  /**
   * Declares that this non-GET request changes nothing (a search or query that
   * Garmin happens to take as a POST). A read tool may not send any other kind.
   */
  safeRead?: boolean;
}

export interface UploadFile {
  /** Form field name; Garmin's upload endpoints use `file`. */
  field?: string;
  filename: string;
  contentType?: string;
  data: ArrayBuffer | Uint8Array;
}

export interface DownloadResult {
  bytes: ArrayBuffer;
  contentType: string;
}

type AccountStub = Pick<GarminAccount, "request">;

/**
 * What tool handlers use to talk to Garmin. It forwards each call to the
 * signed-in user's GarminAccount object, which owns the tokens; nothing here
 * ever sees one.
 *
 * Paths may contain `{displayName}` and `{profileId}`; the account object fills them in.
 */
export class GarminClient {
  constructor(
    private readonly account: { request(req: GarminRequest): Promise<GarminResult> } | AccountStub,
    private readonly tool?: string,
    /** The calling tool only reads; its non-GET requests are not changes. */
    private readonly readOnly = false,
  ) {}

  /** GET returning parsed JSON. An empty answer (204) is `null`. */
  get<T = any>(path: string, query?: Query, options?: Omit<RequestOptions, "query">): Promise<T> {
    return this.json<T>({ method: "GET", path, query, ...options });
  }

  post<T = any>(path: string, json?: unknown, options?: RequestOptions): Promise<T> {
    return this.json<T>({ method: "POST", path, json, ...options });
  }

  put<T = any>(path: string, json?: unknown, options?: RequestOptions): Promise<T> {
    return this.json<T>({ method: "PUT", path, json, ...options });
  }

  delete<T = any>(path: string, options?: RequestOptions & { json?: unknown }): Promise<T> {
    return this.json<T>({ method: "DELETE", path, ...options });
  }

  /** POST/PUT a raw text body, for the few endpoints that are not JSON. */
  sendText<T = any>(
    method: "POST" | "PUT",
    path: string,
    text: string,
    contentType: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.json<T>({ method, path, body: { text, contentType }, ...options });
  }

  /** multipart/form-data upload. */
  upload<T = any>(path: string, file: UploadFile, options?: RequestOptions & { fields?: Record<string, string> }): Promise<T> {
    const data =
      file.data instanceof Uint8Array
        ? (file.data.buffer.slice(file.data.byteOffset, file.data.byteOffset + file.data.byteLength) as ArrayBuffer)
        : file.data;
    return this.json<T>({
      method: "POST",
      path,
      query: options?.query,
      headers: options?.headers,
      timeoutMs: options?.timeoutMs ?? 60_000,
      multipart: {
        fields: options?.fields,
        files: [{ field: file.field ?? "file", filename: file.filename, contentType: file.contentType, data }],
      },
    });
  }

  /** GET returning raw bytes (FIT, GPX, images, ZIP exports). */
  async download(path: string, query?: Query, options?: Omit<RequestOptions, "query"> & { accept?: string }): Promise<DownloadResult> {
    const result = await this.call({
      method: "GET",
      path,
      query,
      headers: options?.headers,
      timeoutMs: options?.timeoutMs ?? 60_000,
      accept: options?.accept ?? "*/*",
      binary: true,
    });
    return { bytes: result.bytes ?? new ArrayBuffer(0), contentType: result.contentType };
  }

  private async json<T>(req: GarminRequest & { safeRead?: boolean }): Promise<T> {
    const result = await this.call(req);
    if (result.status === 204 || result.text.length === 0) return null as T;
    try {
      return JSON.parse(result.text) as T;
    } catch {
      return result.text as T;
    }
  }

  private async call(request: GarminRequest & { safeRead?: boolean }): Promise<Extract<GarminResult, { ok: true }>> {
    const { safeRead, ...req } = request;
    // The backstop behind scope checks: whatever a tool marked "read" does, it
    // cannot send Garmin a request that changes data.
    if (this.readOnly && req.method !== "GET" && !safeRead) {
      throw new Error(`read-only tool ${this.tool ?? "?"} attempted ${req.method} ${req.path}`);
    }
    const result = await this.account.request({ ...req, tool: req.tool ?? this.tool, readOnly: this.readOnly });
    if (!result.ok) throw new GarminError(result.message, 0, result.code, result.retryAfterSeconds);
    if (result.status >= 400) {
      const detail = errorDetail(result.text);
      const message = `Garmin API error ${result.status}${detail ? `: ${detail}` : ""}`;
      throw new GarminError(message, result.status, result.status === 404 ? "not_found" : "http_error");
    }
    return result;
  }
}

/** Pull the human-readable part out of a Garmin error body, and nothing else. */
function errorDetail(text: string): string {
  if (!text || text.length > 100_000) return "";
  try {
    const data = JSON.parse(text) as unknown;
    if (!data || typeof data !== "object") return "";
    const record = data as Record<string, any>;
    let detail: unknown =
      record.message ?? record.content ?? record.detailedImportResult?.failures?.[0]?.messages?.[0] ?? record.error;
    if (detail && typeof detail === "object") {
      const inner = detail as Record<string, unknown>;
      detail = inner.content ?? inner.message;
    }
    return typeof detail === "string" ? detail.slice(0, 400) : "";
  } catch {
    return "";
  }
}
