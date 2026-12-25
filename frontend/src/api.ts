const TIMEOUT = 20_000;

/** The server answered, and refused. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: any;
  constructor(status: number, error: { code?: string; message?: string; details?: unknown } = {}) {
    super(error.message ?? "Something went wrong. Try again.");
    this.status = status;
    this.code = error.code ?? "UNKNOWN";
    this.details = error.details;
  }
}

/** No usable answer: the change may or may not have been saved. */
export class ConnectionError extends Error {
  constructor() { super("No connection. Check your internet and try again."); }
}

/** The session ended, so whoever was waiting must simply stop. */
export class SessionEnded extends Error {}

/** True when nobody can tell whether a change was saved. */
export const isUncertain = (error: unknown) =>
  error instanceof ConnectionError || (error instanceof ApiError && error.status >= 500);

let session = new AbortController();
let onSessionEnd = () => {};
export const whenSessionEnds = (listener: () => void) => { onSessionEnd = listener; };

/** Cancels every running request, so none of them can bring data back after a logout. */
export function abortRequests() {
  session.abort();
  session = new AbortController();
}

export async function api<T = any>(method: string, path: string, body?: object): Promise<T> {
  const { signal } = session;
  let status: number;
  let json: any;
  try {
    const response = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && JSON.stringify(body),
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
    });
    status = response.status;
    // Cloudflare's own error pages are not JSON.
    json = await response.json().catch((error) => { if (response.ok) throw error; });
  } catch {
    throw signal.aborted ? new SessionEnded() : new ConnectionError();
  }
  if (signal.aborted) throw new SessionEnded();
  if (status === 401 && json?.error?.code === "UNAUTHORIZED") {
    onSessionEnd();
    throw new SessionEnded();
  }
  if (status >= 400 || !json?.success) throw new ApiError(status, json?.error);
  return json.data;
}

/** Every page of a list. A record that appears on two pages is kept once. */
export async function fetchAll<T>(list: "transactions" | "settlements", id: keyof T, status: string): Promise<T[]> {
  const rows = new Map<unknown, T>();
  let cursor: string | null = null;
  do {
    const query: URLSearchParams = new URLSearchParams({ status, limit: "1000", ...(cursor && { cursor }) });
    const page: any = await api("GET", `/${list}?${query}`);
    for (const row of page[list]) rows.set(row[id], row);
    cursor = page.next_cursor;
  } while (cursor);
  return [...rows.values()];
}
