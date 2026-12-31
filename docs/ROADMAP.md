# Roadmap

Counting House is a private, local-first personal finance tracker for one UK household: statements,
exports and screenshots in; validated, git-versioned data out. This page says what it holds to, what
it does not do yet, and what is worth revisiting. [ARCHITECTURE.md](ARCHITECTURE.md) describes the
system as built, and [DECISIONS.md](DECISIONS.md) records why it is the way it is.

## Principles

1. **The data is the product.** Plain JSON and JSONL with JSON Schemas, in a git repository of your
   own, whose history is the audit log. The app is replaceable; the data isn't.
2. **Nothing enters the data without review.** Every import is a draft you check side by side with
   the original document.
3. **Every number has provenance.** Records link to the import and the document they came from.
4. **Fine detail, recomputable enrichment.** Every source field is kept, including the raw row.
   Categories, payees and transfer links are derived and can be worked out again at any time.
   Format changes are versioned migrations; nothing ever needs importing again.
5. **Local and private.** The server binds to loopback and sits behind a login, reached on your own
   machine or private network. The only third parties are ones you set up: the model providers whose
   destination you approved in Settings → Models (Anthropic, Google through Antigravity, or an endpoint
   you declare; a local model sends nothing out), the identity provider you configure for sign-in, the
   optional Trading 212 live feed (read-only), and the opt-in public market data feeds (Frankfurter for
   daily exchange rates and Yahoo Finance for fund/ETF prices, which send only public currency codes,
   ISINs, tickers and dates — never holdings, quantities or balances). Personal data goes to no outside
   model until you approve its destination. Research sends public queries only: fund names, ISINs,
   provider product pages.
6. **UK-native.** The tax year runs from 6 April to 5 April. ISA, LISA, pension, Personal Savings
   Allowance and FSCS rules are dated tables with sources ([UK_RULES.md](UK_RULES.md)).
7. **Deterministic where possible, AI where necessary, verified always.** CSV, OFX, QIF and text
   exports parse locally. PDFs and screenshots are read by a model into a strict schema. Both then
   go through validation, reconciliation, duplicate checks and account matching.
8. **Assumptions are data, not code.** Every modelling parameter (returns, volatility, inflation,
   fees, interest rates, withdrawal rate, growth rates, the State Pension) is a dated, sourced record
   with a range, a scope and a history. Agents set them from research; yours win. Code keeps only
   fallbacks, and the UI labels them as fallbacks.
9. **Computed and inferred are different things.** Estate value, balances, cash flow, allowances and
   tax positions are pure, tested equations ([FORMULAS.md](FORMULAS.md)). Insights are inferred and
   stored with their evidence, confidence, model and prompt version. The UI never shows one as a
   computed figure, and an inference never changes a source fact.
10. **Research accumulates.** What agents find about your funds and providers is stored once, dated
    and sourced, and projections and insights read it instead of working it out again.
11. **Intelligence throughout.** Every page combines its computed figures with the inferences and
    research that bear on it; there is no single "insights" page.

## Not built yet

- **Capital gains beyond shares and funds in your taxable accounts** (FORMULAS.md §24): crypto, loan notes from a
  takeover, and reliefs. Splits, takeovers, demergers, capital and equalisation paid back, and transfers between
  spouses are worked out from what you record; reading them from a platform's own rows is not built, but for splits.
- **Open Banking** read-only feeds, in place of exports (read-only Trading 212 live valuations and filled-order
  drafts, plus opt-in public daily FX rates and fund/ETF prices, are built).
- **Multi-person household mode:** joint accounts with split ownership (`ownershipShare`) are built; full
  two-partner tax returns and allowances are not. A transfer of shares to or from your spouse or civil partner is
  recorded on your side alone (FORMULAS.md §24): your partner's pool is not kept.
- **Small (non-micro) company accounts and direct filing submission:** micro-entity accounts, accrual/cash/flat-rate
  VAT schemes, prior-period adjustments, distributable reserves & dividends, salary-vs-dividend modelling,
  Companies House / HMRC iXBRL generation, and isolated Company Ask are built (FORMULAS.md §22); full FRS 102
  small-company accounts and direct online filing submission through HMRC/Companies House APIs are not.

## Worth revisiting

- **Documents in git.** Original statements and screenshots are committed with the data (roughly
  0.1–1 MB each). If the repository grows heavy: Git LFS, or turning that off in Settings.
- **Reading twice.** A second model reads a document again whenever its own arithmetic cannot
  confirm the first reading ([INGESTION.md](INGESTION.md), "Checking every figure"). Worth revisiting
  if the second reading rarely changes anything.
