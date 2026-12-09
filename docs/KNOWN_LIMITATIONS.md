# Known Limitations (`KNOWN_LIMITATIONS.md`)

1. **Debugger Infobar:** Chrome displays the `"started debugging this browser"` infobar while `chrome.debugger` is attached to the clicked tab. It disappears automatically when the run finishes and detaches.
2. **DevTools Conflict:** Opening Chrome DevTools on the same tab while a run is active detaches `chrome.debugger` (Chrome allows only one debugger client per tab). The extension handles this cleanly and reports a failure toast.
3. **Restricted Pages:** Chrome blocks `chrome.debugger` and `chrome.scripting` on `chrome://`, `about:`, `edge://`, `devtools://`, `file://` (unless explicitly enabled), and the Chrome Web Store.
4. **Pay-or-Consent / Accept-Only Walls:** Sites that provide no reject path or require payment/subscription cannot be bypassed; the extension aborts safely without accepting.
5. **LangSmith Free-Tier Retention:** LangSmith's free Developer plan retains traces for 14 days and caps at 5,000 traces/month. The local append-only JSONL log (`logs/runs.jsonl`) retains full local history offline.
6. **Free-Tier LLM Privacy:** Free-tier LLM APIs (e.g., Gemini free tier) may be used by the provider to improve products per provider terms. Only minimal, sanitized banner text/labels are sent—never cookies, full URLs, or input values.
