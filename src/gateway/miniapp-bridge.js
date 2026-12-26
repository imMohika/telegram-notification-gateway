// Only readiness and close events go to the parent frame. Launch data is ephemeral.
const miniApp = (() => {
  let initData = new URLSearchParams(location.hash.slice(1)).get("tgWebAppData")
  history.replaceState(null, "", location.pathname)
  function notify(eventType) {
    const payload = JSON.stringify({ eventType, eventData: {} })
    if (window.TelegramWebviewProxy) window.TelegramWebviewProxy.postEvent(eventType, "{}")
    else if (window.external?.notify) window.external.notify(payload)
    else if (parent !== window) parent.postMessage(payload, "https://web.telegram.org")
  }
  const messages = {
    400: "Check the fields and try again.",
    401: "This session is unavailable. Reopen the current menu in Telegram.",
    403: "Your account cannot perform this action.",
    409: "The saved record changed. Reopen the menu and review it again.",
    413: "This request is too large.",
    429: "Too many requests. Wait before trying again.",
  }
  function failure(status) {
    const message = messages[status] || "Result unknown. Check the controller before trying again."
    return Object.assign(new Error(message), { status })
  }
  function clear() { initData = null }
  window.addEventListener("pagehide", clear)
  notify("web_app_ready")
  return {
    get active() { return !!initData },
    close() { clear(); notify("web_app_close") },
    async post(input = {}) {
      if (!initData) throw failure(401)
      let response, data
      try {
        response = await fetch(location.pathname, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...input, initData }),
          credentials: "omit", cache: "no-store", redirect: "error"
        })
        data = await response.json()
      } catch {
        throw failure(0)
      }
      if (!initData || !response.ok || !data.ok) throw failure(response.status)
      return data.result
    }
  }
})()
