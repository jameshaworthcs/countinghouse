---
name: finance-frontend-craft
description: Frontend design, typography, layout, copy, and visual-verification craft for Counting House, a private local-first UK personal-finance web app. Use when building, refining, or auditing pages and components in src/web/.
license: Apache-2.0
metadata:
  attribution: Adapted from google-gemini/demolab (skills/gemini-frontend-design), licensed under Apache-2.0, tailored to Counting House's privacy and financial-UI invariants.
  version: "1.0.0"
---

# Counting House Frontend Craft

Adapted from `google-gemini/demolab` (`skills/gemini-frontend-design`, Apache-2.0) and tailored for Counting House — a dense, private, local-first UK personal-finance web app.

Where anything in `demolab` conflicts with `CLAUDE.md`, **`CLAUDE.md` wins without exception**.

## 1. Non-Negotiable Precedence & Invariants

- **Zero external assets or third-party calls (`CLAUDE.md` Privacy invariant):**
  - **No CDNs, analytics, or web fonts.** Use the system sans stack (`--font-sans`) defined in `src/web/index.css`; never add Google Fonts, `<link rel="preconnect">`, or external scripts/stylesheets.
  - **No `generate_image` or decorative photography.** Visuals are functional inline SVGs, charts, and Lucide icons. Never generate or embed external/AI imagery.
- **Privacy mode (`.sensitive`):** Every monetary value, balance, salary, or identifying figure must carry `.sensitive` (via `<Money>` or directly) so privacy mode blurs it cleanly.
- **Computed vs inferred:** Never present an agent inference as a computed figure. Label modelling fallbacks as fallbacks, and keep the "check everything yourself" disclaimer (`CheckEverything`) on Self Assessment output.
- **British English:** Use British spelling and UK financial terminology everywhere (`categorise`, `annualised`, `favour`, `tax year`, `pence`, `cheque`, `Direct Debit`). Keep copy plain, concise, and free of marketing hype, exclamation marks, or em-dash clutter.
- **Established tokens and kit:** Build on the light/dark tokens in `src/web/index.css` (`--canvas`, `--panel`, `--panel-2`, `--panel-3`, `--line`, `--ink`, `--ink-2`, `--ink-3`, `--accent`, status tokens) and shared primitives in `src/web/components/ui.tsx`. Reserve status colours (`--good`, `--warn`, `--serious`, `--bad`) strictly for genuine semantic status, paired with an icon or label — never colour alone.

## 2. Opening Screen & Information Architecture

- **Open straight into live data and workspace:** Never put a marketing hero banner, splash strip, or decorative intro ahead of figures, controls, or tables. Start pages directly with `PageHeader` (`<h1>`) and the primary working view.
- **Handle sparse and empty data gracefully:** First-month, single-account, and empty states must remain calm, legible, and free of broken layouts, oversized empty boxes, or misleading zeroes. Use `EmptyState` or concise plain-text guidance rather than placeholder chrome.
- **Sustain craft across light, dark, and mobile (`390x844`):** Every table, toolbar, drawer, and chart must remain readable without horizontal page overflow or colliding controls on narrow screens.

## 3. Typography & Numeric Discipline

- **System sans + tabular figures (no currency monospace):**
  - Use `--font-sans` for all UI prose, labels, dates, percentages, and currency figures.
  - Reserve `--font-mono` (`font-mono`) strictly for code-like identifiers, raw references, ISINs, tax codes, prompt versions, keyboard shortcuts (`Kbd`), and audit/session payloads — **never** for £ amounts, totals, or dates.
  - Apply **`font-variant-numeric: tabular-nums`** (`.tabular` or Tailwind `tabular-nums`) on **all** £ amounts (including `<Money>`, `<Delta>`, `<Stat>` values, and summary rows), percentages, dates (`YYYY-MM-DD` and formatted dates), counts, and numeric table columns so figures align vertically and never jitter when values update.
- **4-step compact typographic scale (dense financial UI):**
  - Standardise body/component sizes onto 4 disciplined steps below the page `<h1>` (instead of scattering arbitrary pixel sizes like `11.5px`, `12.5px`, `13.5px`, `15px`, `17px`, `19px`):
    1. **Section / Card heading:** `15px`–`16px` (`text-[15px]` / `text-base`), semibold.
    2. **Body / Primary control:** `14px` (`text-sm`), regular/medium.
    3. **Dense table / Secondary UI:** `13px` (`text-[13px]`), regular/medium.
    4. **Caption / Table header / Micro metadata:** `12px` (`text-xs`), medium/regular (avoid sub-`12px` text in primary reading flows and never put `< 13px` text as primary page-header copy).
  - Page `<h1>` (`22px` in `PageHeader`) and headline KPI numbers (`22px` in `Stat`) sit above the 4-step body scale; differentiate subheadings, labels, and totals with weight and `--ink` / `--ink-2` / `--ink-3` rather than inventing extra sizes.
- **Sentence case & readable measure:**
  - Use **sentence case** for headings, UI labels, form labels, and table headers — avoid tracked-out `ALL CAPS` micro-labels (`uppercase tracking-wider`) except for unavoidable acronyms (`ISA`, `LISA`, `PAYE`, `VAT`, `CT600`, `ISIN`, `AER`, `OCF`).
  - Keep narrative prose (reviews, callouts, explanations) to a comfortable measure (`<= 65ch`) with consistent sizing across paragraphs and lists.

## 4. Surfaces, Controls & Zero Decorative Clutter

- **No nested card-in-card cages:** Group sections inside a `Card` using whitespace, `1px` dividers (`border-line`), or subtle surface tint (`bg-panel-2`) rather than placing bordered `Card`s or shadowed boxes inside another `Card`.
- **No decorative non-interactive chips, badges, or eyebrow kickers:**
  - Start sections directly with `<h1>` or `<h2>` — do not stack `.eyebrow` kickers above headings.
  - Reserve `Badge` / `StatusBadge` for genuine semantic status (e.g. overdue, reconciled, stale, draft/failed) or interactive count/filter affordances. Do not wrap ordinary metadata (account type, tax year, publisher, category name) in decorative pills/chips where plain typographic hierarchy (`text-ink-3`, middot separation, or table columns) is clearer.
- **Segmented toggles and tabs over bordered button clusters:**
  - Use `Segmented`, `Tabs`, radios, `Switch`, or `<select>` for mode switches, time ranges, and view filters rather than rows of separate bordered `Button`s.
  - Keep one clear primary action (`variant="primary"`) per section or dialog footer.
- **Charts (`src/web/components/charts/`):**
  - Follow the built-in chart rules: fixed `SERIES` order (never cycled), single axis, `Legend` for 2+ series, table view on every `ChartFrame`, and status colours only for status.

## 5. Motion & Reduced-Motion Hygiene

- **Explicit transition properties only:** Never use `transition-all` or `transition: all`. Always name the exact properties (`transition-colors`, `transition-opacity`, `transition-transform`, or explicit CSS property lists) with brisk ease-out timing (`140ms–240ms`).
- **Honour `prefers-reduced-motion: reduce`:** Provide a global `@media (prefers-reduced-motion: reduce)` rule in `src/web/index.css` (and avoid relying on continuous idle animations like `animate-pulse` without a reduced-motion guard) so keyframe animations, spinners/pulses, and transitions settle cleanly for users who prefer reduced motion.

## 6. Pre-Delivery Checklist & Mandatory Visual Verification

Before calling any `src/web/` change done:

1. **Code & craft check:**
   - [ ] Zero external URLs, CDNs, web fonts, analytics, or generated images.
   - [ ] All £ amounts, percentages, dates, and numeric columns use `tabular-nums` (`.tabular`) and `.sensitive` where private.
   - [ ] Typography adheres to the 4-step compact scale (no new ad-hoc pixel sizes), sentence-case labels, and `--font-sans` for currency.
   - [ ] No nested card-in-card borders, no decorative non-interactive chips/eyebrows, segmented/tab controls for mode switching.
   - [ ] Zero `transition-all` / `transition: all`; `@media (prefers-reduced-motion: reduce)` respected.
   - [ ] British English copy; computed vs inferred boundary and chart rules intact.
2. **Static checks:** `npm run check` passes cleanly (server + web typecheck, ESLint, Vitest).
3. **Visual verification via `npm run screens` (mandatory):**
   - Build and serve demo data with a throwaway login (never real `data/`):
     ```bash
     npm run demo:reset && npm run build
     export SCREENS_USER=demo SCREENS_PASSWORD=demo-password-1
     FINANCE_USERNAME=$SCREENS_USER FINANCE_PASSWORD_HASH="$(FINANCE_NEW_PASSWORD=$SCREENS_PASSWORD npm run -s set-password -- --print-hash)" \
       FINANCE_DATA_DIR=demo-data PORT=4770 npm run serve &
     npm run screens -- --base http://127.0.0.1:4770
     ```
   - Use `--only <name>` with `--dark` and `--mobile` for targeted passes during iteration, then run the full capture before finishing.
   - When a change affects empty, first-month, or low-data states, also run `npm run demo:sparse`, serve `FINANCE_DATA_DIR=demo-sparse` on a separate port, and capture with `npm run screens -- --base http://127.0.0.1:4771 --out screens-sparse`.
   - **Inspect the actual PNGs** in `screens/` (light desktop, dark desktop, and `390x844` mobile) — do not just count files or rely on zero console errors. Confirm crisp alignment, contrast, no clipped text, and no horizontal overflow.
