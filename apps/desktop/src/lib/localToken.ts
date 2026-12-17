let cached = "";

type LateRuntime = { token?: () => Promise<string> };
type TauriRuntime = { core?: { invoke?: (command: string) => Promise<string> } };

export async function lateLocalToken(): Promise<string> {
  if (cached) return cached;
  const { lateRuntime, __TAURI__ } = window as unknown as {
    lateRuntime?: LateRuntime;
    __TAURI__?: TauriRuntime;
  };
  const nativeToken = lateRuntime?.token ?? (() => __TAURI__?.core?.invoke?.("late_token"));
  try {
    const t = ((await nativeToken()) ?? "").trim();
    if (t) {
      cached = t;
      return t;
    }
  } catch {
    /* The native runtime may be unavailable in a dev browser. */
  }
  if (!import.meta.env.DEV) return "";
  // Browser dev requires the operator to provide the token from the local file.
  const token = new URLSearchParams(window.location.hash.slice(1)).get("late-token")?.trim();
  try {
    if (token) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      window.sessionStorage.setItem("late.devToken", token);
    }
    cached = token || window.sessionStorage.getItem("late.devToken") || "";
  } catch {
    cached = token || "";
  }
  return cached;
}

export function lateAuthHeaders(base?: Record<string, string>): Record<string, string> {
  const headers = { ...(base ?? {}) };
  if (cached) headers["X-Late-Token"] = cached;
  return headers;
}
