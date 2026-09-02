// page_hook.js
(function () {
  // Stamped by content.js from the manifest version. An extension reload does not
  // re-inject content scripts into open tabs, so a tab opened before an update
  // keeps running the previous build of this file, complete with its old fetch
  // wrapper and its old log lines. Printing the build makes that obvious in the
  // page console instead of looking like the fix did not take.
  const build =
    (document.currentScript && document.currentScript.dataset.naggyBuild) || "unknown";

  if (window.__naggyHookBuild) {
    console.log(
      "[NaggyOutlook] page_hook.js build", build,
      "not patching: build", window.__naggyHookBuild, "already hooked this page"
    );
    return;
  }
  window.__naggyHookBuild = build;

  console.log("[NaggyOutlook] page_hook.js build", build, "loaded – patching fetch and XHR");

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

  // If GetReminders is broken on this mailbox, reminders have to come from some
  // other OWA endpoint. Rather than guess, record which service.svc actions this
  // session actually uses and print the list once, so the choice is informed.
  const seenActions = new Set();
  let discoveryTimer = null;

  const noteServiceAction = (url) => {
    const match = /[?&]action=([A-Za-z0-9_]+)/.exec(url);
    if (!match) return;
    if (seenActions.has(match[1])) return;
    seenActions.add(match[1]);
    if (discoveryTimer !== null) clearTimeout(discoveryTimer);
    discoveryTimer = setTimeout(() => {
      console.log(
        "[NaggyOutlook] service.svc actions seen in this page so far:",
        Array.from(seenActions).sort().join(", ")
      );
    }, 15000);
  };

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
      return noteFailure("non-JSON body", url, source, describeBody(trimmed));
    }

    let data;
    try {
      data = JSON.parse(trimmed);
    } catch (err) {
      return noteFailure(
        "unparseable JSON: " + (err && err.message), url, source, describeBody(trimmed)
      );
    }

    if (!postReminders(data, source)) {
      console.log("[NaggyOutlook] JSON parsed, but not a reminders payload", source, url);
      return false;
    }
    return true;
  };

  // A GetReminders call failing is an Outlook-side condition, not a fault in this
  // extension, so it is logged at log level. console.warn and console.error both
  // get collected into the browser's extension issue list, which turns a server
  // 500 into something that looks like a broken extension.
  let consecutiveFailures = 0;
  let diagnosedFailure = false;

  const noteFailure = (why, url, source, detail) => {
    consecutiveFailures += 1;
    console.log(
      "[NaggyOutlook] GetReminders unusable (" + why + ")",
      "source:", source, "url:", url,
      "consecutive failures:", consecutiveFailures,
      detail === undefined ? "" : detail
    );
    if (consecutiveFailures === 3 && !diagnosedFailure) {
      diagnosedFailure = true;
      console.log(
        "[NaggyOutlook] GetReminders has failed 3 times in a row. This is Outlook " +
        "answering badly, not a parsing problem. Check the same request in the " +
        "Network tab with this extension disabled: if it still fails, reminders " +
        "cannot be sourced from GetReminders on this mailbox."
      );
    }
    return false;
  };

  const noteSuccess = () => {
    consecutiveFailures = 0;
    diagnosedFailure = false;
  };

  // Resolves true when a reminders payload was extracted and forwarded.
  const inspectRemindersResponse = (res, url, source) => {
    const readBody = (response) => {
      let clone;
      try {
        clone = response.clone();
      } catch (e) {
        return Promise.resolve(null);
      }
      return clone.text().catch(() => null);
    };

    if (!res.ok) {
      // Read the body anyway: the 500 body is where Outlook says what went wrong.
      return readBody(res).then((text) =>
        noteFailure("HTTP " + res.status, url, source, describeBody(text))
      );
    }

    const contentType = (res.headers && res.headers.get("content-type")) || "";
    if (contentType && !contentType.toLowerCase().includes("json")) {
      return readBody(res).then((text) =>
        noteFailure("content-type " + contentType, url, source, describeBody(text))
      );
    }

    return readBody(res).then((text) => {
      if (text === null) {
        return noteFailure("body unreadable", url, source);
      }
      const ok = handleRemindersBody(text, url, source);
      if (ok) noteSuccess();
      return ok;
    });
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
      (err) => noteFailure("request rejected", template.url, "self-poll", err && err.message)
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
        if (url.indexOf("/owa/service.svc") !== -1) noteServiceAction(url);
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

    if (typeof url === "string" && url.indexOf("/owa/service.svc") !== -1 && !isGetRemindersUrl(url)) {
      noteServiceAction(url);
    }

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
          noteFailure("HTTP " + this.status, url, "xhr", describeBody(this.responseText));
          return;
        }

        const contentType = (this.getResponseHeader("content-type") || "").toLowerCase();
        if (contentType && !contentType.includes("json")) {
          noteFailure("content-type " + contentType, url, "xhr", describeBody(this.responseText));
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
