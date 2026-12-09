# Web Invigilator — Click-to-Run Cookie Consent Manager

A **Manifest V3 Chrome extension** and **local Node.js/TypeScript companion** that rejects all non-essential cookies when you click its pinned toolbar icon.

## Architecture
- **Extension (`extension/`)**: Thin MV3 service worker (`activeTab`, `debugger`, `scripting`) with **no popup or options UI**. Only attaches `chrome.debugger` to the clicked tab, relays CDP traffic over `127.0.0.1`, renders Shadow-DOM status/HITL toasts, and detaches on every exit path.
- **Companion (`companion/`)**:
  - **Tier 1 (`rules/*.json`)**: Fast, zero-LLM deterministic rules for OneTrust, Cookiebot, Didomi, Quantcast/TCF, TrustArc, and a multilingual generic fallback.
  - **Dark-Pattern Engine (`companion/src/toggleEngine.ts`)**: Semantic polarity classification (inverted opt-out toggles, pre-ticked boxes, double-negative detection, locked strictly-necessary toggles, unsafe `X`/Accept blocking, re-read before Save).
  - **Verifier (`companion/src/verifier.ts`)**: Independent `V1` (UI + scroll-lock + 1.5s settle re-check), `V2` (CMP JS APIs & cookies), and `V3` (re-open preference center).
  - **Tier 2 (`companion/src/llm/`)**: Stagehand v3 + structured LLM (`google/gemini-2.5-flash` default, configurable fallbacks) over a minimal, sanitized banner subtree with strict R5 code-level allowlist validation.
  - **Tier 3 (HITL)**: Minimal Shadow-DOM Proceed/Cancel prompt triggered only on genuine ambiguity (defaults to Cancel on timeout).
  - **Observability (`companion/src/observability/`)**: LangSmith root traces + child spans + `verification_score` feedback, backed by an append-only local JSONL log (`logs/runs.jsonl`) and `npm run stats`.

---

## Setup & Installation

### 1. Prerequisites
- **Node.js 22+** (tested on v24.16.0)
- **Google Chrome**

### 2. Install & Configure
```bash
npm install
cp .env.example .env
```
Edit `.env` to add your API keys:
- `GOOGLE_API_KEY`: Your Gemini API key (used only for Tier 2 when Tier 1 rules do not match).
- `LANGSMITH_TRACING=true` and `LANGSMITH_API_KEY`: Optional, for LangSmith dashboards.

### 3. Build the Extension & Start the Companion
```bash
npm run build:extension
npm start
```
> On first run, the companion generates a random per-install `127.0.0.1` relay token in `.relay-token` (or uses `RELAY_TOKEN` from `.env`) and `npm run build:extension` bundles it into `extension/dist/background.js`.

### 4. Load the Unpacked Extension in Chrome
1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select the `extension/` directory
4. Pin **Web Invigilator** to your Chrome toolbar

---

## Permissions Rationale
- `activeTab`: Grants temporary access only to the tab you explicitly click.
- `debugger`: Attaches `chrome.debugger` (CDP) on click to inspect cross-origin iframes/shadow DOM and drive Playwright/Stagehand; detached immediately on finish, error, or navigation.
- `scripting`: Injects the isolated Shadow-DOM toast/HITL UI on click.
- No broad `<all_urls>` host permissions, no `cookies` permission, and no secrets stored in the extension.

---

## Privacy & Redaction
- The extension never runs automatically on page load.
- Secrets (`GOOGLE_API_KEY`, `LANGSMITH_API_KEY`) live only in `.env` in the companion.
- Telemetry records **hostname only** (no paths, query strings, cookies, or input values).
- Tier 2 sends only a minimal, sanitized view of the banner subtree (text truncated, input values stripped). Note that free-tier LLM APIs (such as Gemini free tier) may be used by the provider to improve their products per provider terms.
- Set `LANGSMITH_TRACING=false` in `.env` to disable remote tracing completely while keeping the local `logs/runs.jsonl` log.

---

## Observability & LangSmith
- **Free-Tier (Developer Plan) Limits:** 1 seat, **5,000 base traces/month**, **14-day data retention** (traces older than 14 days are purged). Local `logs/runs.jsonl` retains full history offline.
- **Recommended LangSmith Views:** Filter/chart by tags (`tier:rules|llm|human`, `outcome:*`, `failure:*`, `family:*`) and `verification_score` feedback (`0` or `1`).
- **Local Stats CLI:**
  ```bash
  npm run stats
  ```

---

## Testing
- **Unit tests:** `npm test`
- **14-fixture E2E regression suite:** `npm run test:e2e`
- **Typecheck:** `npm run typecheck`
