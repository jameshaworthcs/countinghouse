# UI Craft Audit & Polish Plan

Audit of `src/web/` against [`.agents/skills/finance-frontend-craft/SKILL.md`](../.agents/skills/finance-frontend-craft/SKILL.md) and [`CLAUDE.md`](../CLAUDE.md).

This document records the baseline findings and defines a phased, low-risk polish pass — **not** a speculative visual redesign. Existing colour tokens (`src/web/index.css`), chart rules (`src/web/components/charts/`), privacy mode (`.sensitive`), and computed-vs-inferred boundaries remain intact.

---

## 1. Baseline: What Already Passes

- **Privacy & zero external assets:** Zero CDN URLs, analytics, web fonts, or generated images anywhere in `src/web/`. System sans (`--font-sans`) and monospace (`--font-mono`) tokens are defined locally in `src/web/index.css`.
- **Opening screen format:** Every route opens directly into live data or workspace via `PageHeader` (`<h1>`) with zero marketing hero banners.
- **Explicit CSS transitions:** Zero occurrences of `transition-all` or `transition: all` in `src/web/`. All existing utility transitions are explicit (`transition-colors`, `transition-transform`, `transition-opacity`).
- **Chart invariants:** `ChartFrame` (`src/web/components/charts/common.tsx`) enforces fixed `SERIES` order, single axis, `Legend` for 2+ series, and a sortable `DataTable` twin on every chart.

---

## 2. Findings & Implementation Plan

Work through these phases in order, keeping commits small and verifying visually with `npm run screens` after each user-facing batch.

### Phase 1 — Mandatory `tabular-nums` & Currency Typography (Highest Impact)

**Findings:**
1. Core numeric primitives omit `tabular-nums`:
   - `src/web/components/ui.tsx:227-231` (`Money`): renders `sensitive` without `tabular-nums`, relying on callers to remember `.tabular` (many inline/KPI callers omit it).
   - `src/web/components/ui.tsx:234-248` (`Delta`): neither the currency change nor the parenthetical percentage uses `tabular-nums`.
   - `src/web/components/ui.tsx:250-264` (`Stat`): headline value container omits `tabular-nums` (and `src/web/index.css:178` carries an older comment excluding standalone figures).
2. Two parallel class conventions exist: custom `.tabular` (150 hits) and Tailwind `tabular-nums` (30 hits).
3. Currency rendered in monospace:
   - `src/web/components/TaxReturn.tsx:337`: Self Assessment online-entry £ values use `font-mono text-[14px] font-semibold tabular`. Currency should stay in `--font-sans` with `tabular-nums` (keep `font-mono` strictly for box/code identifiers, audit payloads, and raw transcripts).
4. Standalone £ amounts, percentages, counts, and date columns missing `tabular-nums`:
   - `src/web/pages/Dashboard.tsx:330` (Estate value `48px` display), `Dashboard.tsx:252-253` (`CoverageNote` dates).
   - `src/web/pages/Spending.tsx:43` (`ChangeNote` %), `Spending.tsx:113` (`rateChange` %), `Spending.tsx:261` (small purchases count), `Spending.tsx:299` (Next date column in recurring payments table).
   - `src/web/pages/Investments.tsx:151` (`growthPct`), `Investments.tsx:158` (`xirr`).
   - `src/web/pages/Projections.tsx:128-134` (expanded holding return/volatility/charges cells), `Projections.tsx:315` (range percentages), `Projections.tsx:382` (year-on-year % diff).
   - `src/web/components/charts/bars.tsx:363` (allocation bar percentages).
   - `src/web/components/Agreements.tsx:24,72,96,123` and `src/web/components/Proposals.tsx:185,221` (dates beside `tabular-nums` amounts).

**Planned changes:**
- Add `tabular-nums` by default to `Money`, `Delta`, and `Stat` in `src/web/components/ui.tsx` (and update `src/web/index.css:178-181`).
- Remove `font-mono` from currency output in `src/web/components/TaxReturn.tsx:337`.
- Add `tabular-nums` to the unaligned dates, percentages, and counts listed above.
- Keep `.tabular` working in `index.css` so no existing call site regresses, and prefer Tailwind `tabular-nums` in touched lines.

---

### Phase 2 — `prefers-reduced-motion` Hygiene

**Findings:**
- Only 3 call sites (`src/web/components/Proposals.tsx:133`, `src/web/pages/Proposal.tsx:427,487`) use `motion-safe:animate-[...]` and `src/web/lib/scroll.ts:3` checks `matchMedia`.
- `src/web/index.css` has **no global `@media (prefers-reduced-motion: reduce)` rule** covering CSS transitions (`index.css:186`, `transition-colors`, `transition-transform`) or animations.
- `src/web/components/Layout.tsx:92` renders an unguarded `animate-pulse` status dot for running agent sessions.
- Spinners (`animate-spin`) in `src/web/components/ui.tsx:57,126,158`, `src/web/pages/Review.tsx:1507`, and `src/web/pages/Import.tsx:73` spin unconditionally.

**Planned changes:**
- Add a global `@media (prefers-reduced-motion: reduce)` rule in `src/web/index.css` that collapses transition durations (`0.01ms`) and disables keyframe animations (preserving scroll-behaviour instant fallback).
- Guard `Layout.tsx:92` with `motion-safe:animate-pulse` so the running-session indicator stays solid and calm under reduced motion.
- Keep `index.css:186` explicit (`transition: filter 150ms ease-out;`).

---

### Phase 3 — Eliminate Nested Card-in-Card Cages

**Findings:**
1. **`<Stat>` cards nested inside `<Card>`** (double rounded borders + double `shadow-card`):
   - `src/web/pages/Investments.tsx:285-315` (`Retirement outlook` `<Card>` wraps four `<Stat>` cards).
   - `src/web/pages/Projections.tsx:293-300` (`Today's position` `<Card>` wraps four `<Stat>` cards).
2. **Bordered inner sub-boxes inside `<Card>`**:
   - `src/web/components/CompanyTax.tsx:142` (`rounded-lg border border-line bg-panel-2`)
   - `src/web/components/CompanyVat.tsx:189` (`rounded-lg border border-line bg-panel-2`)
   - `src/web/components/ModelsCard.tsx:395` (`rounded-lg border border-line bg-panel-2/60`)
   - `src/web/components/TaxReturn.tsx:63,78` (`rounded-lg border border-line bg-panel-2`)
   - `src/web/components/ReadAgain.tsx:87,149` (`rounded-lg border border-line`)
   - `src/web/pages/Review.tsx:513,539,563` (`rounded-lg border border-line`)

**Planned changes:**
- Add a `surface?: 'card' | 'subtle'` (or `flat?: boolean`) prop to `Stat` in `src/web/components/ui.tsx` that renders `bg-panel-2 rounded-lg` without an outer border or card shadow when placed inside a `Card`, and use it in `Investments.tsx:287-306` and `Projections.tsx:295-298`.
- Soften inner bordered cages (`CompanyTax.tsx`, `CompanyVat.tsx`, `ModelsCard.tsx`, `TaxReturn.tsx`, `ReadAgain.tsx`, `Review.tsx`) to subtle surface tint (`bg-panel-2`) or `1px` dividers (`border-t border-line`) where borders only duplicate the enclosing `Card` boundary. (Leave `overflow-x-auto` table frames alone where borders clip scrolling tables cleanly.)

---

### Phase 4 — Typography Scale Consolidation & Sentence-Case Labels

**Findings:**
1. **Font-size sprawl (21 distinct size classes in `src/web/`):**
   - Body cluster has seven half-pixel steps: `text-[12px]` (263), `text-[12.5px]` (287), `text-[13px]` (269), `text-[13.5px]` (34), `text-sm`/`text-[14px]` (33), `text-[14.5px]` (2), `text-[15px]` (11).
   - Sub-`12px` text appears 108 times: `text-[10.5px]` (2: `TaxReturn.tsx:329`, `TransactionList.tsx:248`), `text-[11px]` (18: `Dashboard.tsx:156,161`, `Investments.tsx:142,152`, `Transactions.tsx:222,236`, `Review.tsx:306,351`, `Coverage.tsx:37`, `CompanyFiling.tsx:343`, `Audit.tsx:202`, `Sessions.tsx:305`, `Layout.tsx:85,89,187`, `ui.tsx:443,558`), `text-[11.5px]` (88 across 28 files, led by `ui.tsx:116` `Badge`).
   - Ad-hoc intermediate headline/figure sizes: `text-[17px]` (`MonthReview.tsx:310`), `text-[18px]` (`Earmarks.tsx:188`, `TaxYear.tsx:459`), `text-[20px]` (`TaxReturn.tsx:120`, `Review.tsx:1426,1677`), `text-[24px]` (`Earmarks.tsx:183`), `text-[28px]` (`Spending.tsx:261`, `TransactionList.tsx:381`).
2. **Uppercase micro-labels:**
   - `src/web/components/MonthReview.tsx:249`: `text-[11.5px] font-semibold tracking-wide text-ink-3 uppercase` on table group subheadings (`Money in and spending by kind`).
   - `src/web/components/Layout.tsx:187`: `Demo data` banner tag uses `uppercase tracking-wide` (review carefully — keep the demo banner prominent and unmistakable per `CLAUDE.md`).

**Planned changes:**
- Lock onto the 4-step compact scale defined in `finance-frontend-craft`:
  - Step 1 (Section / Card heading): `15px` (`text-[15px]`) / Dialog title `16px` (`text-base`).
  - Step 2 (Body / Primary control): `14px` (`text-sm`).
  - Step 3 (Dense table / Secondary UI): `13px` (`text-[13px]`).
  - Step 4 (Caption / Table header / Micro metadata): `12px` (`text-xs`).
  - Plus page `<h1>` (`22px` in `PageHeader`), KPI `Stat` value (`22px`), and Overview Estate value (`48px`).
- Start in `src/web/components/ui.tsx` (align `Badge`, `Stat`, `Field`, `Switch`, `Drawer`, `tableClasses`) and high-visibility pages (`Dashboard.tsx`, `Spending.tsx`, `Investments.tsx`, `Projections.tsx`, `Accounts.tsx`, `Transactions.tsx`, `TaxYear.tsx`, `MonthReview.tsx`, `Earmarks.tsx`), collapsing `12.5px` → `13px` or `12px`, `13.5px` → `14px` or `13px`, `14.5px` → `14px`, and lifting `10.5px`/`11px` readable captions to `12px`.
- Switch `src/web/components/MonthReview.tsx:249` to sentence case (`text-xs font-semibold text-ink-3`).

---

### Phase 5 — Trim Decorative Non-Interactive Badges & Tighten Filter Controls

**Findings:**
1. **Non-status metadata wrapped in `<Badge>`** (where plain typography is cleaner; keep semantic `StatusBadge`, warnings, `SourceTag`, and interactive counts intact):
   - `src/web/components/Agreements.tsx:82` — category name pill.
   - `src/web/components/Goals.tsx:51` — goal kind pill.
   - `src/web/components/LiveFeed.tsx:146` — `optional` pill beside section heading.
   - `src/web/pages/Accounts.tsx:118` — `company` pill beside a heading that already has `Building2` icon and explanatory description.
   - `src/web/pages/Sessions.tsx:59,915` — `KIND_NAMES[s.kind]` and `o.type` neutral pills.
   - `src/web/pages/Settings.tsx:283,298` — `KIND_WORDS[g.kind]` and `system` metadata pills.
   - `src/web/components/Audit.tsx:160,218` — `commit …` and category pills in dense log rows.
   - `src/web/components/Proposals.tsx:193` — category pill on every transaction preview row.
   - `src/web/components/Intel.tsx:105`, `src/web/pages/Dashboard.tsx:232`, `src/web/pages/Projections.tsx:43` — muted `confidence` pills (render as plain `text-xs text-ink-3` unless confidence is `low` and deserves a subtle warning).
2. **Filter toggle control:**
   - `src/web/pages/Transactions.tsx:154`: standalone `Uncategorised` toggle `<Button variant={... ? 'primary' : 'ghost'}>` mixed into a row of `<Select>` controls. Consider converting to a clean `Segmented` toggle or integrating cleanly into the filter toolbar so `primary` styling stays reserved for primary actions.

**Planned changes:**
- Replace the purely descriptive `<Badge>` usages above with plain typographic hierarchy (`text-xs text-ink-3` with middot separators or dedicated columns), keeping all semantic status badges (`StatusBadge`, `warn`/`bad`/`good` tones, `Fallback`/`stale` `SourceTag`s, and nav count indicators) untouched.
- Refine `Transactions.tsx:154` filter toggle and verify toolbar wrapping on desktop and mobile.

---

### Phase 6 — Sparse-Data & Mobile Presentation (`demo:sparse`)

**Findings to check and polish under `demo:sparse` (1 month of data) and `390x844` mobile:**
- `src/web/pages/Spending.tsx:149-179`: `Income and spending by month` renders 12 monthly slots even when only 1 month has data (11 blank slots). Verify visually under `demo:sparse`; consider trimming leading all-zero months or displaying a concise single-month note when fewer than 2 months have data (matching `Dashboard.tsx:107` and `Spending.tsx:234`).
- `src/web/pages/Investments.tsx:106-112`: 5-card KPI row (`grid-cols-2 lg:grid-cols-5`) leaves an awkward single orphan card on row 3 at mobile/tablet widths (`2 + 2 + 1`). Verify on `390x844` mobile and consider `last:col-span-2 lg:last:col-span-1` or pairing cleanly.
- `src/web/pages/Spending.tsx:119,184` & `src/web/pages/Dashboard.tsx:236-241`: verify long comparison subtitles (`too little data in the previous period to compare`) do not clip or unbalance KPI cards on `390x844` mobile.
- `src/web/pages/Projections.tsx:35-68` (`ScenarioCard`): verify unavailable-scenario messaging and alignment under `demo:sparse`.

---

## 3. Visual Verification Plan (`npm run screens`)

Always verify against demo data (never real `data/`), with a throwaway login so the sign-in flow is exercised:

```bash
# 1. Full demo dataset (light, dark, mobile)
npm run demo:reset && npm run build
export SCREENS_USER=demo SCREENS_PASSWORD=demo-password-1
FINANCE_USERNAME=$SCREENS_USER FINANCE_PASSWORD_HASH="$(FINANCE_NEW_PASSWORD=$SCREENS_PASSWORD npm run -s set-password -- --print-hash)" \
  FINANCE_DATA_DIR=demo-data PORT=4770 npm run serve &
SERVER_PID=$!
npm run screens -- --base http://127.0.0.1:4770
kill $SERVER_PID

# 2. Sparse dataset (1 month of data)
npm run demo:sparse
FINANCE_USERNAME=$SCREENS_USER FINANCE_PASSWORD_HASH="$(FINANCE_NEW_PASSWORD=$SCREENS_PASSWORD npm run -s set-password -- --print-hash)" \
  FINANCE_DATA_DIR=demo-sparse PORT=4771 npm run serve &
SPARSE_PID=$!
npm run screens -- --base http://127.0.0.1:4771 --out screens-sparse
kill $SPARSE_PID
```

During iteration on a single phase, use targeted captures before the full sweep:
- `npm run screens -- --base http://127.0.0.1:4770 --only overview` (add `--dark` or `--mobile` as needed).

### Priority PNGs to Inspect Directly

| Screen (`screens/` & `screens-sparse/`) | What to check |
|---|---|
| `login.png` | Clean spacing, crisp typography, no console errors on sign-in |
| `overview.png`, `overview-dark.png`, `overview-mobile.png` | `tabular-nums` alignment on Estate value, deltas, KPIs, account balances; `MonthReview` sentence-case subheadings; mobile 2-col KPI wrapping |
| `spending.png`, `spending-dark.png` (+ `screens-sparse/spending.png`) | Tabular `%` and recurring next dates; 1-month sparse chart & subtitle wrapping |
| `investments.png` (+ `screens-sparse/investments.png`, mobile) | Flat `Stat` tiles inside `Retirement outlook` (no nested card borders); 5th KPI mobile layout; tabular growth `%` and XIRR |
| `projections.png`, `projections-dark.png`, `projections-mobile.png` (+ sparse) | Flat `Stat` tiles inside `Today's position`; scenario cards under sparse data; tabular expanded holding rates |
| `transactions.png`, `transactions-mobile.png`, `transaction-drawer.png` | Filter bar alignment (`Uncategorised` control); tabular dates & amounts; legible sub-date (`12px` min) |
| `self-assessment.png`, `tax.png` | Non-monospace tabular figures in `TaxReturn` boxes; softened callout/inner panels; `CheckEverything` disclaimer intact |
| `accounts.png`, `earmarks.png`, `proposal.png`, `sessions.png`, `settings-audit.png` | Reduced decorative badge noise; clean card/divider hierarchy; consistent 4-step font scale |

Clean up temporary `screens/` and `screens-sparse/` directories (both untracked / `screens/` gitignored) or leave only `screens/` as gitignored before committing code by explicit path.
