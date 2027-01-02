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

## Known rarer tax edge cases

Recorded under the 2 January 2027 rule (mixed or missing records are accepted and marked to check rather than worked out every way; rarer cases are logged here with invented figures). Those marked **less tax** can show less than is due with no warning; the others are marked to check, or can only show more.

### Capital losses and corporate actions ([FORMULAS.md](FORMULAS.md) §24, after #253)

- **Box 47 after an unread-only or crypto-only first year** (marked to check): 2023/24 has a £1,000 unread sale that lost £12,000, and 2024/25 has box 47 = £12,000; 2024/25 counts £0 and warns. Giving the first year's own box 47 or loss gets it counted.
- **Box 26 above whole records** (more tax, never less): £2,000 gained with box 26 = £50,000 (or an old box 26 on a closed return) uses more losses silently.
- **Unread-loss year and return-vs-tab status:** a year whose unread sale made a loss does not hint that a loss may exist (more tax); your own boxes 45 and 47 settle the return while the Capital gains tab still says an earlier year is not known.
- **Corporate-action cash and rates:** a £0 corporate-action row (such as a name change) or a few pounds of cash holds up readiness until recorded; takeover cash more than 60 days after cannot be settled by the takeover's record (a payout on the new shares within 60 days for as much is taken as it: **less tax, no warning**, if the takeover's own money has no row); **less tax, no warning:** takeover or redemption cash converted at a stale rate (£45,000 equalisation, $60,000 redeemed) can match a nearby record, and the sale is then left out, until an "Add exchange rate" action is added there; a GBX corporate-action row offers an exchange-rate button that refuses it.
- **Other CGT working notes:** the "Say what it left" button is offered where box 45 is what clashes; a true box 45 can be flagged because only two histories are tried; a platform-only year's problem list omits crypto or other sales (still marked incomplete); box 26 alone could bound an unread year; a platform-only or unread-only year gives no note on this year's box 27 (still blocked).
- **Stated-cost check over an unknown split** (**can be less tax, no warning** in the sale's year, if the cost you gave is too high): where you gave a manual disposal's allowable cost yourself, the "your records come to" (`stated-cost`) check can rest on an unknown split without saying so.

### Director's loan and mixed pay journals ([FORMULAS.md](FORMULAS.md) §22, after #255)

- **Waiting dividend with no settle route yet** (marked to check): a dividend parked elsewhere before going to the loan stays marked to check; reversing it to dividends and paying again makes the Dividends tab treat the second journal as paying another dividend of the same amount (`paidBy`).
- **Netted or refunded PAYE:** PAYE held back and PAYE you paid typed as one net line loses the split in the entry itself (**less tax, no warning:** £0, not £1,687.50); PAYE refunded through payroll (`directors-salaries` £14,000, `paye` £6,000 / loan −£20,000) charges £2,025 (more tax for the year of the loan, and that much less for the next, with a general note).
- **Pay or dividends parked in other codes or brought forward** (more tax): amounts in `deferred-income`, `loans-due-within-year`, `other-reserves`, `prepayments`, `paye`, a dividend debited to `retained-earnings`, or pay/dividends brought forward in `accruals`, `debtors:other` or `creditors:other` are taken as not yours: £6,750 on £20,000 for the year of the loan, and that much less for the year you borrowed again, with a note.
- **Small warnings and settling side effects:** plain payroll with National Insurance can warn of a small range; settling waiting pay adds a payroll month to the filing page's employee hint (0.08 to 0.17); settling advice does not yet mention locked periods.
- **Multi-line and same-day loan quirks:** an ordinary journal that both debits and credits `directors-loan` is taken as a loan and a repayment (£4,000 lent Jun 2024, ±£4,000 Sep 2025 moves £1,350 from 2024 to 2025: **less tax for the first, no warning**); when three or more separate credits on one day are interleaved between taxed and untaxed, only all-untaxed-first and all-taxed-first are checked, so a period can show £0 where another order gives £2,868.75 (**can be less tax**, with a general note at most); opening journals used as a history (+£20,000 in June 2023, −£20,000 in December 2023, books from January 2024, £20,000 lent that month) are one balance, so £6,750 is charged with no warning.

### Section 464ZA matching and HMRC Example 2 ([FORMULAS.md](FORMULAS.md) §22, after #254)

- **Enacted statute confirmation:** confirm CTA 2010 s464ZA(1), (4) and (5) on legislation.gov.uk (and HMRC's CTM61645 flowchart) once the site returns; #254 rests on Finance Act 2013 Schedule 30 (s464C), the 2025 draft clause, and CTM61600–61640.
- **CTM61630 Example 2 overpayment note** (**less tax than HMRC's example for the first period, no warning;** the figure follows the Act's words): missed when a dividend put to the loan makes the overpayment (£6,000 lent 1 Jun, £6,000 repaid 20 Dec, £4,000 dividend 29 Dec, £6,000 lent 3 Jan), when it applies twice, or past 9 months; shown only on the earlier period, not the one charged more, and sometimes when no extra charge arises.
- **Borrowing again soon:** the note can miss its last day when that is today and you also borrowed today (add `today` to `lasts` in `soonNote`).
- **Order of words:** a period with matched repayments and nothing borrowed again says "by that rule" before any rule is named (CTM61640's example, 2025).

### Takeover share arrivals ([FORMULAS.md](FORMULAS.md) §24, after #256)

- **Extra £0 row beside matching rows** (**less tax, no warning**), such as 100 of 300 new shares moved between platforms and shown as a £0 buy: counted as a gift where the other rows already match the takeover (a gain of £2,250, not £3,000).
- **Two takeovers into one share a year apart** (**less tax, no warning**), with an "all you held" holding between them and the second's rows not as many as its record: those rows are counted as well (the last filter in `arrivalsOf` drops the later takeover's rows too).
- **Gifts that add up to a missing platform's part** can be taken for it, and the real rows for gifts (either way, no warning).
- **Moving an "all you held" holding's day** after late shares came, without its number and cost, loses a purchase in between: £3,000, not £2,000 (more tax). The warning should say to change them too. Shares sold in between stay flagged.
- **Follow-on warnings:** new shares split within 60 days of the takeover give a false warning; old shares leaving as a £0 sell stay flagged.
