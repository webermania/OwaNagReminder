# OwaNagReminder

Extra, hard-to-miss reminders for meetings in Outlook on the web. A small Chrome and Edge extension (Manifest V3) that opens a reminder window two minutes and fifteen seconds before a meeting starts — one that comes to the front and stays on screen until you close it, even when the Outlook tab is in the background. It runs entirely in the browser: no server, no Graph API permission, no access token.

## Who it is for

Anyone who lives in Outlook on the web and still arrives late because the built-in reminder is one dismissible toast behind a dozen tabs.

## How it works

Outlook on the web already asks its own server for your reminders. The extension reads a copy of that answer and schedules its own windows from it — it adds reminders, it does not change Outlook's.

```
Outlook Web ──fetch──> Office 365
     │  (GetReminders response)
     ▼
page_hook.js    reads a copy of the response, inside the page
     │  postMessage
     ▼
content.js      forwards the reminder list to the extension
     │  chrome.runtime
     ▼
background.js   tracks meetings, sets alarms, opens the reminder window
```

- `page_hook.js` runs in the page and wraps `fetch`. When Outlook calls its internal `GetReminders` service, the hook parses a copy of the response; it never alters the call or its result.
- `content.js` passes the reminder list to the service worker.
- `background.js` keeps a small snapshot of upcoming meetings, updates it when a meeting is added, moved or removed, and uses `chrome.alarms` to open a focused popup window (`reminder.html`) two minutes and fifteen seconds before each start. The toolbar button lists the meetings currently tracked.

## Install

1. Clone or download this repository.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on Developer mode.
3. Choose **Load unpacked** and select the folder.
4. Open Outlook on the web and sign in as usual.

## Permissions and limits

- Host access is limited to the Outlook on the web domains (`outlook.office.com`, `outlook.office365.com`, `outlook.cloud.microsoft`); the extension touches no other site.
- It uses `notifications`, `alarms`, `storage`, `scripting` and `windows`, and nothing else.
- It depends on Outlook's internal `GetReminders` call. If Microsoft changes or removes that call the extension cannot read reminders; it records the failure in the extension log rather than failing silently.
- It is a small personal tool (version 0.2) with no automated tests.

## Privacy

Everything stays in the browser. The extension reads only the reminder list Outlook has already fetched, keeps a snapshot of meeting subjects and start times in local storage so it can tell what changed, and sends nothing anywhere.

## Build

There is no build step; the code loads as it is. `resize_icons.py` regenerates the icon sizes from a single source image if you change the icon.

## Why I built this

I kept missing meetings because the Outlook reminder was easy to dismiss and hid behind other tabs. I wanted one that stays in front until I deal with it.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
