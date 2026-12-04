// Same-origin JSON client for the FactoryOS API. The browser never talks to MQTT or the database.
const BASE = "/api/v1";
let csrfToken = null;
const listeners = new Set();

export class ApiError extends Error {
  constructor(status, body) {
    const error = (body && body.error) || {};
    super(error.message || `Request failed (HTTP ${status}).`);
    this.status = status;
    this.code = error.code || (status === 0 ? "NETWORK_ERROR" : "HTTP_" + status);
    this.details = error.details || null;
    this.requestId = error.request_id || null;
  }
  get denied() { return this.status === 403 && this.code === "PERMISSION_DENIED"; }
  get unauthenticated() { return this.status === 401; }
  get unavailable() { return this.status === 503 || this.status === 0 || this.status === 502 || this.status === 504; }
}

export function setCsrf(token) { csrfToken = token; }
/** Called with the error when any request gets 401 so the app can return to sign-in. */
export function onUnauthenticated(listener) { listeners.add(listener); return () => listeners.delete(listener); }

function query(params) {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export async function request(method, path, { body, params, signal, quiet401 = false } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let response;
  try {
    response = await fetch(BASE + path + query(params), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError(0, { error: { code: "NETWORK_ERROR", message: "The FactoryOS server cannot be reached. Check the connection and try again." } });
  }
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await response.json().catch(() => null) : await response.text();
  if (!response.ok) {
    const error = new ApiError(response.status, typeof data === "object" ? data : null);
    if (error.unauthenticated && !quiet401) for (const listener of listeners) listener(error);
    throw error;
  }
  return data;
}

export const api = {
  get: (path, params, options = {}) => request("GET", path, { ...options, params }),
  post: (path, body = {}, options = {}) => request("POST", path, { ...options, body }),
  put: (path, body = {}, options = {}) => request("PUT", path, { ...options, body }),
  patch: (path, body = {}, options = {}) => request("PATCH", path, { ...options, body }),
  url: (path, params) => BASE + path + query(params),
};
