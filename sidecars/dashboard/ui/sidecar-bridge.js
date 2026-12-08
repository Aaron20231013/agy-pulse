/**
 * Lightweight sidecar frontend bridge for agy-pulse.
 * Replaces Antigravity's default /preload.js to avoid eager get-conversation-metadata
 * calls (which synchronously execute agentapi and accumulate event JSON files on disk).
 */
(function () {
  const injected =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === "object" && window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
      : null;
  const rawSearch =
    typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === "string" && window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : window.location.search || "";
  const search = rawSearch && !rawSearch.startsWith("?") ? `?${rawSearch}` : rawSearch;
  const params = new URLSearchParams(search);
  const token = (injected && typeof injected.token === "string" ? injected.token : null) ?? params.get("token");
  const conversationId =
    (injected && typeof injected.conversationId === "string" ? injected.conversationId : null) ??
    params.get("conversationId") ??
    "";

  window.addEventListener("message", (event) => {
    if (event.data?.type === "theme-change") {
      const vars = event.data?.payload?.cssVariables;
      if (vars && typeof vars === "object") {
        for (const [key, value] of Object.entries(vars)) {
          document.documentElement.style.setProperty(key, value);
        }
      }
    }
  });

  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (token) {
      headers.set("X-Sidecar-Token", token);
    }
    return fetch(url, { ...options, headers });
  }

  window.sidecar = {
    conversationId,
    fetch: secureFetch,
    ui: {
      setTabTitle(title) {
        try {
          window.parent.postMessage(
            {
              type: "set-tab-title",
              payload: { title: typeof title === "string" ? title : null }
            },
            "*"
          );
        } catch {}
      }
    }
  };
})();
