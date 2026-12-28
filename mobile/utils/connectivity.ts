/**
 * Is the phone able to reach the Keke server right now?
 *
 * Driven by real traffic: a request that got no answer triggers one small check, and only a failed
 * check counts as offline (a single slow request does not). While offline it keeps checking, so the
 * app notices the connection coming back without the user doing anything.
 */
import { getApiUrlWithOverride } from "@/utils/apiUrlOverride";

const PROBE_TIMEOUT_MS = 6_000;
const RETRY_MS = [3_000, 5_000, 8_000, 15_000];

let online = true;
let probing = false;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function setOnline(next: boolean) {
  if (next) {
    failures = 0;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (online === next) return;
  online = next;
  listeners.forEach((fn) => fn());
}

/** Any HTTP answer, even an error page, proves the server is reachable. */
async function serverAnswers(): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(getApiUrlWithOverride(), { method: "HEAD", cache: "no-store", signal: abort.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkConnection(): Promise<void> {
  if (probing) return;
  probing = true;
  const ok = await serverAnswers();
  probing = false;
  setOnline(ok);
  if (ok) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(
    () => void checkConnection(),
    RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]
  );
}

export const isOnline = () => online;

export function subscribeConnectivity(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** No answer from the server at all (as opposed to an answer that says "error"). */
export function isNoResponseError(error: unknown): boolean {
  const e = error as { response?: unknown; request?: unknown; code?: string; message?: string } | null;
  if (!e || typeof e !== "object" || e.response) return false;
  if (e.code === "ERR_CANCELED") return false;
  if (e.code === "ERR_NETWORK" || e.code === "ECONNABORTED" || e.code === "ETIMEDOUT") return true;
  return /^(network error|timeout of \d+)/i.test(String(e.message ?? ""));
}

/** The server could not be asked, or could not answer: what we already know is still the best we have. */
export function isTemporaryFailure(error: unknown): boolean {
  const e = error as { response?: { status?: number }; status?: number } | null;
  const status = Number(e?.response?.status ?? e?.status ?? 0);
  return isNoResponseError(error) || status === 401 || status === 408 || status === 429 || status >= 500;
}

/** Call from axios response interceptors. */
export function reportResponse() {
  if (!online) setOnline(true);
}
export function reportFailure(error: unknown) {
  if ((error as { response?: unknown } | null)?.response) reportResponse();
  else if (online && isNoResponseError(error)) void checkConnection();
}
