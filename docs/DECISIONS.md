# Architecture & Product Decisions (`DECISIONS.md`)

> Every open decision (`U1`–`U11`) is recorded here with the chosen option, rationale, and what would make us change our mind.

---

## U1. Stagehand Version and Transport
- **Decision:** Use **Stagehand v3 (`@browserbasehq/stagehand` `3.7.4`)** with `env: "LOCAL"` and `localBrowserLaunchOptions.cdpUrl` pointing to our local `127.0.0.1` WebSocket CDP relay backed by `chrome.debugger`.
- **Rationale:** Stagehand v4 (`4.5.0`) runs its own core engine inside a Stagehand-provided Chrome extension (`getExtensionArchive`), which creates two competing extension lifecycles when paired with our thin click-to-run MV3 extension. Stagehand v3 connects cleanly over a standard CDP WebSocket URL (`cdpUrl`), matching our `chrome.debugger` relay architecture without a second extension.
- **What would change our mind:** If the Phase 0 spike shows Stagehand v3 cannot connect over our `chrome.debugger` relay (e.g., missing browser-level CDP commands that cannot be synthesized cleanly) or fails on cross-origin iframes, we will evaluate Stagehand v4 or a direct Playwright + AI SDK `generateObject` fallback.

## U2. Tier 1 Deterministic Execution Path
- **Decision:** Execute Tier 1 rules via **Playwright (`1.65.2`)** connected over the same `127.0.0.1` CDP relay (`chromium.connectOverCDP`).
- **Rationale:** Playwright provides first-class frame/OOPIF locators (`page.frames()`, `frameLocator`), shadow-DOM piercing locators, `aria-*` / `checked` state inspection, and consistent timeouts—all over the exact same CDP WebSocket path as Stagehand v3. One control path, minimal moving parts.
- **What would change our mind:** If `chromium.connectOverCDP` requires CDP Target/Browser methods that `chrome.debugger` cannot support reliably on real tabs, we would fall back to an in-page content script for Tier 1.

## U3. Human-in-the-Loop (HITL) Surface
- **Decision:** Use a minimal **in-page Shadow-DOM toast** with two buttons (**Proceed** and **Cancel**) and a bounded countdown timer that defaults to **Cancel** on timeout.
- **Rationale:** Windows Focus Assist / notification settings frequently suppress or hide `chrome.notifications`, causing silent timeouts. An isolated Shadow-DOM toast in the active tab is immediately visible, styled cleanly without leaking page CSS, requires zero extra permissions beyond `scripting`, and leaves no persistent UI once dismissed.
- **What would change our mind:** If a site's CSP or full-screen overlay blocks Shadow-DOM injection or pointer events, we could fall back to `chrome.notifications` for that tab.

## U4. Extra Toast States and Copy
- **Decision:** Keep toast copy short and consistent with R2 (`"Consent managed successfully"` / `"Failed to manage consent"`):
  - **No banner found:** `"No consent banner found"` (neutral style, `NO_BANNER` outcome)
  - **Restricted page (`chrome://`, `about:`, `edge://`, Web Store):** `"This page cannot be modified"` (`FAILED_UNSUPPORTED_PAGE`)
  - **Companion offline:** `"Failed to manage consent — companion not running"` (`FAILED_COMPANION_OFFLINE`)
  - **Cookie wall / Accept-only:** `"Failed to manage consent — no reject option available"` (`FAILED_UNSUPPORTED_BANNER`)
  - **Unverified success (UI gone, no API/cookie proof):** `"Consent managed (unverified)"` (`UNVERIFIED_SUCCESS`, recorded separately from `VERIFIED_SUCCESS`)
- **What would change our mind:** User feedback requesting `UNVERIFIED_SUCCESS` be shown as a failure toast instead.

## U5. Companion Startup
- **Decision:** Manual start (`npm start`) for v1 (Phases 1–7); defer **Windows Chrome Native Messaging** auto-start to **Phase 8**.
- **Rationale:** Keeps Phases 1–7 focused on core reliability, security, and verification without Windows registry/manifest installer edge cases.
- **What would change our mind:** Once Phases 1–7 pass all acceptance criteria, implement Phase 8 Native Messaging for Windows.

## U6. Verification Depth (v1)
- **Decision:** Implement **V1 (UI + 1.5s settle re-check)** for all runs, **V2 (CMP JS APIs & consent cookie check)** for known CMPs (`__tcfapi`, `OneTrust`/`OnetrustActiveGroups`, `Cookiebot.consent`, `Didomi`), and **V3 (re-open preference center)** when a settings/cookie trigger is defined in the rule. **V4 (cookie diff)** is logged as informational telemetry only; **V5 (LLM screenshot)** is omitted in v1 to keep token usage minimal.
- **Rationale:** Balances deterministic proof with speed and zero extra LLM cost.
- **What would change our mind:** If real-site testing shows frequent false positives on unknown banners where V1 passes but consent was actually granted.

## U7. LangSmith Integration & Free-Tier Limits
- **Decision:** Use the `langsmith` JS SDK (`0.14.6`) in the **companion only** via `traceable` / `RunTree` + `client.createFeedback(...)` for the 0/1 verification score, configured with standard env vars (`LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT`).
- **Verified Free-Plan (Developer) Limits:** 1 seat, **5,000 base traces/month**, **14-day data retention** (traces older than 14 days are purged; overages above 5,000/mo are dropped on the strict free tier). Local append-only JSONL guarantees zero lost records.
- **What would change our mind:** If LangSmith SDK ESM bundling conflicts with TypeScript/Node, we can use LangSmith's REST API directly with the same schema.

## U8. Tier 1 Rule Source & License
- **Decision:** Write clean-room, data-driven JSON rules in `rules/`, using **Consent-O-Matic** (`cavi-au/Consent-O-Matic`, **MIT License**) solely as structural inspiration for CMP selector patterns.
- **Rationale:** MIT License is permissive, and keeping our own minimal JSON schema tailored to our toggle polarity & verifier model avoids porting browser-extension-specific runtime assumptions.
- **What would change our mind:** Need for broader long-tail CMP coverage post-v1.

## U9. Legitimate Interest (LI) Objections
- **Decision:** Object to non-essential legitimate-interest purposes whenever the CMP exposes LI toggles or an "Object to all / Legitimate Interest" layer, modeled as `action: "OBJECT_LI"` / `polarity: "OPT_IN"` (or `"OPT_OUT"` depending on label semantics) in the toggle engine.
- **What would change our mind:** If a CMP nests hundreds of per-vendor LI toggles behind infinite scroll without a bulk "Object" control, we will bound vendor-list iteration and report `FAILED_UNSUPPORTED_BANNER` or `NEEDS_HUMAN` rather than timing out.

## U10. Accept-Only Sites & Cookie Walls
- **Decision:** Never click Accept, Agree, Allow, or Pay. Abort immediately with `ABORT_COOKIE_WALL` / `FAILED_UNSUPPORTED_BANNER` and show `"Failed to manage consent — no reject option available"`.
- **What would change our mind:** Never — this is a core privacy invariant (R5).

## U11. Test Tooling & Determinism
- **Decision:** Use **Vitest** for unit/integration tests, a local multi-port **Node HTTP fixture server** (two distinct `127.0.0.1` ports to simulate real cross-origin iframes), **mocked LLM responses** for deterministic CI/regression runs, and **headed / `--headless=new` Chrome** with `--load-extension` for real-extension E2E tests.
- **Rationale:** Chrome MV3 extensions with `chrome.debugger` work reliably in headed Chrome and `--headless=new` (not legacy headless). Local multi-port fixtures eliminate network flakiness.
- **What would change our mind:** If `--headless=new` has `chrome.debugger` or `chrome.action` quirks on Windows, we will run E2E in headed Chrome.

---

## Deferred / Optional Ideas
- **Remembering HITL decisions per site:** Deferred post-v1 to keep v1 stateless and avoid stale rules on sites that redesign their banners.
