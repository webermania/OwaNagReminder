// content.js
console.log("[NaggyOutlook] content script loaded", { runtimeId: chrome.runtime?.id });

(function injectPageHook() {
  const src = chrome.runtime.getURL("page_hook.js");
  const s = document.createElement("script");
  s.src = src;
  // Single source of truth for the build number: page_hook.js runs in the page
  // world and cannot reach chrome.runtime, so hand it the manifest version.
  try {
    s.dataset.naggyBuild = chrome.runtime.getManifest().version;
  } catch (_e) {
    // Orphaned content script (extension reloaded under an open tab).
  }
  s.onload = () => {
    console.log("[NaggyOutlook] page_hook.js injected");
    s.remove();
  };
  (document.documentElement || document.head || document.body).appendChild(s);
})();

// page_hook.js announces each payload twice, over postMessage and over a CustomEvent,
// so that a page which breaks one channel does not break both. Forward only the first
// of the pair to the background.
let lastForwarded = { key: "", at: 0 };

function isDuplicate(data) {
  let key;
  try {
    key = JSON.stringify(data);
  } catch (_e) {
    return false;
  }
  const now = Date.now();
  if (key === lastForwarded.key && now - lastForwarded.at < 2000) return true;
  lastForwarded = { key, at: now };
  return false;
}

function forwardRemindersToBackground(data, source) {
  if (isDuplicate(data)) {
    console.log("[NaggyOutlook] skipping duplicate reminders payload from", source);
    return;
  }

  console.log("[NaggyOutlook] content forwarding reminders to background from", source, data);

  if (!chrome.runtime?.id) {
    console.log("[NaggyOutlook] Extension context invalidated (runtime.id missing). Not sending.");
    return;
  }

  try {
    chrome.runtime.sendMessage({
      type: "REMINDERS_FROM_OUTLOOK",
      payload: data
    });
  } catch (e) {
    console.warn("[NaggyOutlook] sendMessage failed:", e);
  }
}

// Listen for messages coming from page_hook.js
window.addEventListener("message", function onMessage(event) {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.type !== "OUTLOOK_GET_REMINDERS") return;

  forwardRemindersToBackground(msg.data, "postMessage");
});

// Also listen for the in-page custom event bridge
window.addEventListener("OUTLOOK_GET_REMINDERS_INTERNAL", function (e) {
  try {
    forwardRemindersToBackground(e.detail, "customEvent");
  } catch (err) {
    console.warn("[NaggyOutlook] error handling internal reminders event", err);
  }
});
