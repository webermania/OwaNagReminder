// page_hook.js
console.log("[NaggyOutlook] page_hook.js loaded – patching fetch and XHR");

(function () {
  // How long a captured reminders payload stays "fresh" before we go and ask for
  // one ourselves. Outlook polls GetReminders on its own; this only covers the
  // case where its call fails, or where it stops calling altogether.
  const STALE_MS = 2 * 60 * 1000;
  const POLL_MIN_MS = 60 * 1000;
  const POLL_MAX_MS = 10 * 60 * 1000;

  const origFetch = window.fetch;

  const getUrlString = (input) => {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    return "";
  };

  const isGetRemindersUrl = (url) =>
    typeof url === "string" &&
    url.includes("/owa/service.svc") &&
    url.includes("action=GetReminders");

  const isRemindersPayload = (data) =>
    data && typeof data === "object" &&
    data.Body && Array.isArray(data.Body.Reminders);

  let lastPayloadAt = 0;

  const postReminders = (data, source) => {
    if (!isRemindersPayload(data)) {
      return false;
    }
    lastPayloadAt = Date.now();
    console.log("[NaggyOutlook] posting Outlook reminders payload from", source, data);
    try {
      window.postMessage({ type: "OUTLOOK_GET_REMINDERS", data }, "*");
    } catch (e) {
      console.warn("[NaggyOutlook] window.postMessage failed", e);
    }
    try {
      window.dispatchEvent(new CustomEvent("OUTLOOK_GET_REMINDERS_INTERNAL", { detail: data }));
    } catch (e) {
      console.warn("[NaggyOutlook] dispatchEvent failed", e);
    }
    return true;
  };

  // Server errors and non-JSON bodies are normal here (expired canary token,
  // Teams-hosted OWA frame, throttling). Log them quietly: console.error would
  // land in the extension's error list and read like a bug in the hook.
  const describeBody = (text) => {
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return "<empty body>";
    return trimmed.length > 200 ? trimmed.slice(0, 200) + "…" : trimmed;
  };

  const handleRemindersBody = (text, url, source) => {
    const trimmed = typeof text === "string" ? text.trim() : "";
    // OWA answers errors with plain text or HTML, e.g. "An unexpected error occurred".
    if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
      console.warn(
        "[NaggyOutlook] GetReminders returned a non-JSON body, ignoring:",
        source, url, describeBody(trimmed)
      );
      return false;
    }

    let data;
    try {
      data = JSON.parse(trimmed);
    } catch (err) {
      console.warn(
        "[NaggyOutlook] GetReminders body looked like JSON but did not parse, ignoring:",
        source, url, err && err.message, describeBody(trimmed)
      );
      return false;
    }

    if (!postReminders(data, source)) {
      console.log("[NaggyOutlook] JSON parsed, but not a reminders payload", source, url);
      return false;
    }
    return true;
  };

  // Resolves true when a reminders payload was extracted and forwarded.
  const inspectRemindersResponse = (res, url, source) => {
    if (!res.ok) {
      console.warn("[NaggyOutlook] GetReminders failed with HTTP", res.status, url);
      return Promise.resolve(false);
    }

    const contentType = (res.headers && res.headers.get("content-type")) || "";
    if (contentType && !contentType.toLowerCase().includes("json")) {
      console.warn("[NaggyOutlook] GetReminders returned content-type", contentType, "- ignoring", url);
      return Promise.resolve(false);
    }

    let clone;
    try {
      clone = res.clone();
    } catch (e) {
      console.warn("[NaggyOutlook] could not clone GetReminders response", e);
      return Promise.resolve(false);
    }

    return clone.text().then(
      (text) => handleRemindersBody(text, url, source),
      (err) => {
        console.warn("[NaggyOutlook] could not read GetReminders body", url, err);
        return false;
      }
    );
  };

  // ---------------------------------------------------------------------------
  // Request template + self-poll
  //
  // Intercepting alone is not enough: if Outlook's own GetReminders call errors
  // out, nothing arrives and no reminder ever fires. So we remember what a real
  // GetReminders request looked like (URL, method, headers, body) and re-issue
  // that exact request when the data goes stale. Same session, same cookies,
  // same canary token, so it is the request Outlook itself would have made.
  // ---------------------------------------------------------------------------
  let template = null;
  let pollTimer = null;
  let pollDelay = POLL_MIN_MS;
  let replayInFlight = false;

  const collectHeaders = (source, into) => {
    if (!source) return;
    try {
      if (typeof source.forEach === "function") {
        source.forEach((value, key) => { into[key] = value; });
      } else if (Array.isArray(source)) {
        for (const pair of source) {
          if (pair && pair.length === 2) into[pair[0]] = pair[1];
        }
      } else if (typeof source === "object") {
        for (const key of Object.keys(source)) into[key] = source[key];
      }
    } catch (e) {
      console.warn("[NaggyOutlook] could not read request headers", e);
    }
  };

  const rememberTemplate = (candidate) => {
    if (!candidate || typeof candidate.body !== "string") return;
    const isFirst = template === null;
    template = candidate;
    if (isFirst) {
      console.log("[NaggyOutlook] captured GetReminders request template", candidate.url);
      schedulePoll(POLL_MIN_MS);
    }
  };

  const replayTemplate = () => {
    if (!template || !origFetch || replayInFlight) return Promise.resolve(false);
    replayInFlight = true;
    console.log("[NaggyOutlook] reminders are stale, re-issuing GetReminders ourselves");

    return origFetch.call(window, template.url, {
      method: template.method,
      headers: template.headers,
      body: template.body,
      credentials: "include"
    }).then(
      (res) => inspectRemindersResponse(res, template.url, "self-poll"),
      (err) => {
        console.warn("[NaggyOutlook] self-poll request failed", err);
        return false;
      }
    ).then((ok) => {
      replayInFlight = false;
      return ok;
    }, (err) => {
      replayInFlight = false;
      console.warn("[NaggyOutlook] self-poll handling failed", err);
      return false;
    });
  };

  function schedulePoll(ms) {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = setTimeout(pollTick, ms);
  }

  function pollTick() {
    // No visibility gate on purpose: a reminder matters most when the Outlook
    // tab is in the background.
    if (Date.now() - lastPayloadAt < STALE_MS) {
      pollDelay = POLL_MIN_MS;
      schedulePoll(POLL_MIN_MS);
      return;
    }

    replayTemplate().then((ok) => {
      // Back off on repeated failure so a broken session does not turn into a
      // request every minute for the life of the tab.
      pollDelay = ok ? POLL_MIN_MS : Math.min(pollDelay * 2, POLL_MAX_MS);
      schedulePoll(pollDelay);
    });
  }

  // ---------------------------------------------------------------------------
  // fetch hook
  // ---------------------------------------------------------------------------
  if (origFetch) {
    // Deliberately not an async function: every non-GetReminders call must pass
    // straight through, so unrelated page failures (CSP blocks, aborts) do not
    // get an extension frame on their stack and get blamed on this extension.
    window.fetch = function (...args) {
      const [input, init] = args;
      const url = getUrlString(input);
      if (!isGetRemindersUrl(url)) {
        return origFetch.apply(this, args);
      }

      console.log("[NaggyOutlook] fetch called for GetReminders:", url);

      const headers = {};
      let method = "POST";
      let bodyPromise = Promise.resolve(null);

      try {
        if (input && typeof input === "object" && typeof input.clone === "function") {
          method = input.method || method;
          collectHeaders(input.headers, headers);
          bodyPromise = input.clone().text().catch(() => null);
        }
        if (init) {
          if (init.method) method = init.method;
          collectHeaders(init.headers, headers);
          if (typeof init.body === "string") bodyPromise = Promise.resolve(init.body);
        }
      } catch (e) {
        console.warn("[NaggyOutlook] could not inspect GetReminders request", e);
      }

      bodyPromise.then((body) => {
        rememberTemplate({ url, method, headers, body });
      });

      const pending = origFetch.apply(this, args);
      pending.then(
        (res) => {
          try {
            inspectRemindersResponse(res, url, "fetch");
          } catch (e) {
            console.warn("[NaggyOutlook] error inspecting GetReminders response", e);
          }
        },
        () => { /* the caller owns this rejection */ }
      );
      return pending;
    };
  } else {
    console.warn("[NaggyOutlook] window.fetch not found, skipping fetch hook");
  }

  // ---------------------------------------------------------------------------
  // XHR hook
  // ---------------------------------------------------------------------------
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url, async, user, password) {
    try {
      this.__naggy_url = typeof url === "string" ? url : getUrlString(url);
      this.__naggy_method = typeof method === "string" ? method : "POST";
      this.__naggy_headers = {};
    } catch (_e) {
      this.__naggy_url = "";
    }
    return origXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      if (this.__naggy_headers && typeof name === "string") {
        this.__naggy_headers[name] = value;
      }
    } catch (_e) { /* header capture is best effort */ }
    return origXhrSetHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const url = this.__naggy_url;

    if (isGetRemindersUrl(url)) {
      console.log("[NaggyOutlook] XHR send called for GetReminders:", url);

      rememberTemplate({
        url,
        method: this.__naggy_method || "POST",
        headers: this.__naggy_headers || {},
        body: typeof body === "string" ? body : null
      });

      this.addEventListener("load", function () {
        if (this.status < 200 || this.status >= 300) {
          console.warn("[NaggyOutlook] GetReminders failed with HTTP", this.status, url);
          return;
        }

        const contentType = (this.getResponseHeader("content-type") || "").toLowerCase();
        if (contentType && !contentType.includes("json")) {
          console.warn("[NaggyOutlook] GetReminders returned content-type", contentType, "- ignoring", url);
          return;
        }

        const responseText =
          this.responseType === "text" || this.responseType === "" ? this.responseText : null;
        if (responseText !== null) {
          handleRemindersBody(responseText, url, "xhr");
        } else if (this.response && typeof this.response === "object") {
          if (!postReminders(this.response, "xhr")) {
            console.log("[NaggyOutlook] XHR response is not a reminders payload", url);
          }
        }
      });
    }

    return origXhrSend.apply(this, arguments);
  };
})();
