# Formulas

Every computed figure in the app, written down. These are deterministic: the same data and
assumption records always give the same result. Inferences (Claude's insights) are not here; they
are records with evidence (see [AGENTS.md](AGENTS.md)).

Notation:

- Money is pounds.
- Recorded amounts are summed in integer pence (`src/shared/money.ts`).
- Projections are estimates in floating-point pounds, rounded for display.
- Rates are decimals: 0.05 is 5% a year.

## 1. Which assumption applies

For a key *k* and a target (a fund, an account, its provider, its type, an asset class), the value
is the first found in this order (`src/shared/assumptions.ts`):

1. **Layer.** Your records (`setBy: owner`), then agents' (`agent` or `system`), then the code
   fallback. The first layer with any matching record wins, so your global override beats an
   agent's fund-level value.
2. **Scope, within a layer.** The most specific wins: instrument → account → institution → account
   type → asset class → global.
3. **Time, within a layer and scope.** The newest record wins. A newest record with
   `status: retired` means the layer has nothing at that scope.

Fallbacks may derive from other keys:

- salary growth = earnings growth;
- contribution growth = salary growth;
- spending growth = inflation;
- State Pension growth = max(earnings growth, inflation, 2.5%) (the triple lock).

An agent record whose `reviewBy` has passed is still used, but flagged **stale**.

**Facts and forecasts.** Returns, volatility, inflation, growth and the withdrawal rate are
forecasts, and come only from assumption records. A fund's charge, its make-up, a platform's fee
schedule and an account's current interest rate are facts. They come from statements and research,
in this order:

| Value | Order of precedence |
|---|---|
| Fund charge | your `fee.fund` record → researched OCF → agents' `fee.fund` → fallback |
| Platform fee | your `fee.platform` → researched fee schedule (tiers on the account value, then cap and flat fee) → agents' → fallback |
| Interest | your `interest.rate` → the rate on the account → the interest rate the latest of the account's terms to give one gives, unless it has ended (§4, "Terms") → researched product rate (best name match) → agents' → fallback by account type |
| Fund make-up | your allocation on the instrument → researched allocation → the asset class on the statement (when the latest holdings give none, as a platform's export does not: the latest holdings in any account that gave one for the same fund, by instrument, else ISIN, SEDOL, ticker or name) → "mixed" (unknown) |

## 2. Money

- `toMinor(x) = round(100x)`; sums are of integers; `fromMinor(p) = p/100`.
- A value is valid money iff `round(100x)/100 = x`, exactly. That is the double a 2-dp decimal
  parses to; an absolute tolerance would reject amounts above about £86 million.
- Signs are from your point of view: money in and assets positive; money out and debts negative.
  Repeated debit markers on one amount (such as a minus sign and DR) mean one negative amount.

**Accounts in another currency** (`analytics/fx.ts`). An account keeps its rows in its own currency.
A figure that adds up rows is in pounds, so each row counts at its currency's rate *r* for its own day
("Exchange rates", below; pounds for one unit; 1 for GBP):

- `gbpMinor(row, account) = round(pence × r)`, half away from zero, so a refund is its payment's
  mirror. Rows are turned into pounds one by one, then added up.
- A split payment's lines are rounded cumulatively, so they add up to the whole row in pounds
  (`gbpParts`).
- With no rate the row is in no total, as its account's balance is not in net worth. It is never taken as
  pounds, and never left out unsaid: cash flow, spending, budgets, the month, the Transactions page and a
  company's dividends list what they leave out (`notCounted`: the currency, how many, in and out in it,
  and where), Settings → Data health names each such currency with the accounts and tax documents in it,
  and the accounts whose dividends had tax taken off in it, whatever their own currency (`missingRates`),
  for any day, Ask is told how many (`notInPounds`), Tax → Allowances names the rows and documents'
  figures, and a return is not ready while its year has any (§20).
- Bounds in pounds (`min`, `max`) are compared with the amount in pounds. One with no rate is in no range.
- It applies to cash flow, spending, budgets, baselines, goals, the month's figures, the allowances,
  Self Assessment, the To categorise totals, the previews of rules, proposals and re-applying categories,
  the Transactions page's totals and Ask's tools. A document's figure (interest, dividends, pay, rent,
  gains…) counts at its own currency's rate, for the last day it is for (`figureDay`: its period's end, else
  its date, else its tax year's last day).
- A card payment abroad from an account in pounds is already in pounds: its `original` amount is only
  shown.
- Invariant (`tests/foreign-currency.test.ts`): a store in currency X at *r* gives exactly the figures of
  the same store in pounds whose rows are X's at *r*. A balance turns into pounds whole, so a figure from
  balances can differ from its rows' sum by the pennies they round.

**Exchange rates** (`FxBook`, `analytics/fx.ts`). *r* for a currency on a day *d* (`rateOn`):

| | Rate | Said to be |
|---|---|---|
| Pounds | 1 | `gbp` |
| A rate published (research of kind `fx.rates`) for *d*, or at most 31 days before it (`FX_RULES.carryDays`) | the last on or before *d*: a weekend takes Friday's, and a monthly series serves | `dated`, with the rate's day |
| Published ones, all after *d* | the first of them | `fallback`, with the rate's day |
| None within 31 days before *d*, one in Settings (`settings.fx`) | Settings', whatever the day | `fallback` |
| None within 31 days before *d*, none in Settings | the last published before *d* | `fallback`, with the rate's day |
| None published, none in Settings | none | |

- A day a published rate covers never reads Settings. So editing today's rate in Settings changes no figure
  of such a day: an estate of last June stays what it was.
- A day long after the last published rate does read it: rates of 2023/24 say nothing of today, and must not
  hold today's value still. With none in Settings the old one is used, said to be old, and the Overview warns
  of it when an account in your estate is counted at it today.
- A day before the first published rate takes the first one, not Settings': it is nearer to the day than
  today's rate is, and does not move. It is not that day's rate, so it is a fallback and says so.
- A currency has a rate on every day or on none, so what is left out for want of one never depends on dates.
- On a day two records give, one you gave wins; else the one as of the later day (then the one written later):
  old rates added late never replace newer ones.
- You give a day's published rate where a check asks for it (Tax year → Capital gains, "Add exchange rate"). It is
  a published rate like any other, so it is used from that day as the table says.
- A document's figure is turned into pounds on the last day it is for, and never after the tax year it is of:
  a certificate for 2025/26 issued in June is of money paid by 5 April.
- A row takes its own day's rate, a balance the day it is given for (and a day's opening balance the day
  before's, whose close it is), a price its own day's (§9). So a foreign cash account's change in worth over a
  month is its rows at their days' rates plus what the rate did to the rest of it; in the month's worth split
  that is in the rest (§18).

**Joint accounts** (`shared/ownership.ts`). `Account.ownershipShare` *s* is how much of an account is yours
(1 when not given; a company's account is always taken whole, and in nothing of yours).

- Your share of an amount is `applyShareMinor(p) = round(p × s)`, half away from zero, of the amount in pounds
  first.
- **Rows add up before they are shared.** Each alone, 365 pennies of interest would be £3.65 of yours at a half,
  or nothing at a third. A total of an account's rows is shared once, when added up (`mySumGbp`). Where each row
  needs a share of its own (cash flow by month and category), it is what the row adds to your share of the
  running total of the account's rows of its category, money in and out apart (`sharesOf`). So a stretch of
  rows of a category is your share of it to a penny, and a row's share is the same in every figure and
  period. A transfer between your accounts is rounded alone, so its two sides mirror each other. A split
  payment's lines add up to its row's share.
- A share that comes to nothing in pence is nothing: never money with no exchange rate.
- **Your share counts** in: the estate, its groups and history, and an account's value in pounds; income,
  spending, budgets, baselines, regular payments, goals and the month in review; an investment account's value,
  paid in, growth, history and holdings (its return is the same either way); the FSCS check, whose limit is a
  person's; and interest, dividends, sales, gains and losses for the allowances and Self Assessment, where each
  owner is taxed on theirs. Every line of those says "50% share of joint account".
- **A certificate or statement for a joint account** (`readJoint`, `analytics/joint-documents.ts`) most often
  gives all its interest or dividends, and your share of it counts; one that gives your share already must not
  be shared again. An account's documents of one kind are taken together, and settled by the first of these:
  - its words ("Your 50% share of interest", "your share of"): it is your share, as it is;
  - the account's payments it is for, within 5p: what they come to is all of it; your share of that is yours
    already;
  - less than its payments come to: it cannot be all of it, so it is taken as your share already, and is to
    check;
  - otherwise (more than its payments and not your share of them, or no payments to go by): it is taken as all
    of it, and is to check.

  What is to check is said beside its box on the return, on Self Assessment prep and on Tax → Allowances.
- **One that names no account** (`jointOwnerOf`), from a provider where an account of yours is joint, is that
  account's when it is the only one there, else the one whose payments it comes to, whole or your share. Failing
  that it is not added to payments that count already, and is to check; with no payments there it counts as it
  is, and says so. Where none is joint, nothing changes.
- A dividend voucher naming no account is in your name, so all of it is yours, whatever account it was paid
  into.
- **The whole amount counts** in: the account's own balance and rows; pay, side income, Child Benefit and Gift
  Aid paid into or out of a joint account, which are one person's; what a joint account pays into your ISA or
  pension, all of which uses your allowance; money set aside (§21), whose pots are made of whole payments;
  matching a row to a document or another row; and lists of rows with their totals (the Transactions page,
  Ask's tools, the To categorise page), which add up the rows they show.
- Transactions filters include both end dates. Amount limits apply to the absolute value in pounds,
  including both limits. A payment without a rate cannot match a pound limit. Invalid dates and
  amounts (including negative limits) in links are ignored independently. Ask takes the absolute
  value of each numeric limit and rounds it to pence. If a limit exceeds the safe integer range
  in pence, Ask still applies it but omits the link.
- Money you move into a joint account, or onto a joint mortgage, leaves the other owner's share of it with
  them, and money out of a joint account into one of yours brings theirs. "Where it went" and the worth split
  (§18) say how much, so their items still add up.
- What a joint account pays into your ISA or pension is yours in your share and the rest from outside, in the
  contributions a projection carries on (§3).
- Invariant (`tests/joint-accounts.test.ts`): a store whose accounts are held half and half gives the figures of
  the same store with accounts of your own and every amount halved.

## 3. Coverage and baselines

**Coverage of an account** (`coveredIntervals` in `analytics/coverage.ts`), whatever kind of
account it is, is the union of intervals:

- each committed import's (never one dismissed as "nothing new", which records nothing) statement
  period for the account (`periodStart`–`periodEnd`), or the
  span of its rows (a statement with an opening balance and no rows: its closing day). A draft
  keeps a period only with rows, an opening balance, or (a statement, not a picture of one, with no
  rows) printed totals of nothing in and nothing out ("You have no transactions to display"): a
  page that gives none of these (a loan's balance with a "since 6 April" summary) has none, so it
  covers no days. A statement period in which nothing moved is kept with no balance when none is
  printed, and covers its days;
  - a page whose own text shows it lists no transactions for one of your accounts covers the range it
    lists, to the day before it was viewed when the range reaches that day (`emptyListSection`;
    docs/INGESTION.md, "An empty list of transactions"). A picture of a list never does, nor one for
    an account with payments recorded on those days, checked again when it is committed;
  - a document that does not print its period (an export, a screenshot of a list) covers from its
    first row to its last, widened to the range its section gives (`coversFrom`, `coversTo`;
    `sectionSpan` in `shared/coverage.ts`). The draft proposes it from the range in an export's
    file name, or from how much of a screenshot's list is in view, and you can change it while
    reviewing (docs/INGESTION.md, "Coverage beyond the rows"). A range inside its rows never
    narrows it;
  - a statement that does not print its start runs from the day after the statement before it
    (the latest-ending one with a closing balance) when it opens on that one's closing balance and
    ends within `STATEMENT_CYCLE_DAYS` = 40 of it (`importIntervals`). The balances chain, so a
    quiet stretch before its first row is covered, not missing. Two cycles apart, a statement is
    missing between, and it is not linked. An export's period is its first and last rows, so its
    start is not printed either (unless a range gives it: `fromStated`);
- each hand-entered transaction's day;
- each stretch you confirmed nothing is missing from (`coverage.json`);
- for an account with transactions but no import records: from its first to its last transaction.

**Missing days** (`missingDays`) are the one rule for whether a period's data is complete. Settings
→ Data health, the Tax year page (ISA, LISA, pension and interest figures, and pension
carry-forward), Self Assessment and the capture list's coverage checks all use it. For an account
and a period [*f*, *t*], the missing days are the days it should have data for that its coverage
does not include:

- **From** its opening date (`openedOn`). Without one, from its first covered day when that is
  within `COVERAGE_SLACK_DAYS` = 45 of *f* (statements and exports seldom begin on a period's first
  day); otherwise from *f*, since it may have been open before. Those days are marked
  `openingUnknown`: setting the opening date settles them if it opened later.
- **To** its closing date (`closedOn`), or *t*.
- An account with no rows, balances or statement periods has every such day missing (`noData`).
- **A director's loan has none.** Its movements are the payments you mark (§9), so no document is ever of it:
  the days that can be missing are those of the accounts the payments are on. Days from its opening to its
  first data are listed in Data health all the same (`beforeData`, below), as the estate leaves it out of them.
- **A tax year's figures** need its days to its end or, for a year still settling, to the end of
  the month before last (`settledThrough`, below): by then every statement for those days is out.
  A figure is a minimum while any day is missing. The page names each account's missing days, says
  whether their balances add up (so you can confirm them), and how each is settled: a statement for
  those days, a confirmation, or an opening date. An interest certificate stands for its account's
  year, and a pension statement's totals for the year's contributions, so their accounts need no
  days. A provider's "paid in this tax year" stands for the days to the one it was seen on: only
  those after it are needed.
- **Settings → Data health** lists the missing days back to the start of the oldest tax year whose
  return can still be sent or corrected (`oldestOpenTaxYear`, docs/UK_RULES.md; 6 April 2024 on
  any day to 31 January 2027), or the coverage grid's first month if that is earlier. It lists
  every transaction account in the estate that has data or an opening date, and the valued
  accounts a tax figure rests on (`taxFigureAccounts`: ISAs, the LISA, pensions, and the taxable
  investment accounts and crypto whose sales are taxed), whose balances cannot show what moved, so
  their days are never "adds up". Days before the grid's months are listed apart. Every other
  account in the estate lists the days from its opening to its first data (`beforeData`), which
  the estate leaves it out of: confirming them counts it from its opening (§9, "Known from its
  opening").

**Balance evidence** (`BalanceEngine.evidence`, shown with each stretch no document covers, in
Settings → Data health). For the days from *f* to *t*, with the anchors usable for gaps (§9):

- the balance before them is the last anchor dated before *f*. When nothing is recorded on or
  before the day before the account opened (`openedOn`), that day counts as an anchor of £0, and
  the evidence says so (`fromOpening`);
- the balances after them run to the first anchor dated on or after *t*, or else to the last one
  inside them (the evidence then speaks only `through` that day);
- `adds-up` when every consecutive pair from the one before to the last one after has nothing
  unexplained (§9, **Gaps**); `unexplained`, with the sum of what each pair leaves, when one does
  not; `no-balance` with no anchor before them, or none after the one before.

Adding up shows only the net: a payment and its refund inside the stretch would cancel out. So the
evidence never covers days by itself. You confirm a stretch, and only then does it count
(`shared/coverage.ts`):

- **One at a time:** any stretch except one that leaves something unexplained. It is confirmed to
  the day its balances reach when they add up, else to its end, and never today. You can say why
  nothing is missing (`note`), and the confirmation keeps it.
- **All that add up, at once:** only settled days, up to the end of the month before last
  (`settledThrough`: 31 Aug on any day of October). By then every monthly statement that includes
  those days has been issued. A stretch is capped there, and one that starts later is left out.
  Later days are recent: their statements are still due, and the monthly update asks for them.
- A confirmed stretch whose balances later stop adding up is marked, and stays until you withdraw
  it.
- **Counted as nil on your word** (`yearConfirmedNil`): a confirmed stretch whose balances do not
  add up to show it (an account with no data, no balance after the days, or a valued account) still
  counts as covered, so a tax figure that rests on its account counts those days as nil. The Tax
  year page lists each such stretch in the year under the figure (interest, ISA subscriptions, LISA
  or pension contributions), with your note, and Self Assessment says it beside the interest: any
  interest those days paid is not in the figure. A confirmation whose balances add up is not
  listed: they show it.

**Joint coverage over [from, to]** is the set of days *d* on which every transaction account in the
estate that is open on *d* covers *d*. An account counts from `openedOn`, or its first covered day,
until `closedOn`. The accounts that leave days uncovered are reported, with how many.

A month is **complete** when it lies inside the period and ≥ 90% of its days are jointly covered.

**Baseline** for a period (`analytics/baseline.ts`):

- **If some months are complete:** use only those days.
  - monthly income = Σ income on those days ÷ number of complete months;
  - likewise spending and net.
  - Confidence is high with ≥ 3 complete months, medium with 1–2.
- **Else, if jointly covered days ≥ 28** (`MIN_BASELINE_DAYS`, a month's cycle of pay and bills):
  use those days.
  - monthly x = Σ x on covered days ÷ (covered days ÷ 30.4375).
  - Confidence is low.
  - Fewer days can miss a payday altogether: 20 days of June before the salary on the 25th
    read as a monthly loss.
- **Else:** unavailable, with the limiting accounts named.
- **Spending a student loan pays for you** (tuition fees paid to your university, rows on a
  student loan account) is left out: it is not your own money, and it stops when the course does.
  The month's figures (§14) still count it, as you chose.

**Standard periods** (`standardPeriods`): the last 3 and the last 12 full months. When the last 3
full months have neither a complete month nor 28 covered days (after a first import), the recent
period runs up to today instead, so this month's covered days count.

Income and spending classification is §14.

**Standard error of monthly saving:**

- With ≥ 3 complete months: sd(monthly net) / √n.
- Otherwise: `cashflow.uncertainty` × monthly spending (fallback 25%).

**Contributions per wrapper account**, monthly:

- **Personal (from your cash):** outflows from your bank accounts with that account as
  counterparty, on covered days, per covered month.
  - If there are none, the wrapper's own `contribution` rows ÷ the months it has data for in the
    period.
  - Payroll-funded pensions (workplace, net pay, salary sacrifice) never count as from your cash.
- **External (not from your cash):** employer contributions, tax relief, LISA bonus, and
  payroll-funded contributions, ÷ the months with data.
  - Rows that are a job's payslip money (§11, "Payroll pensions") do not go on once that job has
    ended (`endedOn`, else HMRC's end date) by the period's end: you left, so its payroll pays
    nothing more in. The wrapper says so ("Not continued: …"); your own payments into it still
    count.
- **Expected but not yet seen:**
  - LISA bonus = min(personal, allowance/12) × bonus rate;
  - relief at source = personal × r/(1−r), with r = 20% from the UK tables.
- Bank-side investing with no known destination joins the combined portfolio.

**Averages on the Spending page and Overview** divide by covered days (daily average) or covered
months (rates). A period-on-period change compares rates over covered days, and only when both
periods are at least half covered. What is divided is what was spent on those days alone: with £10 a
day on one account and another's statement missing for half of June, June is £10 a day, not £20. With no
covered day, the daily average is the whole total over the calendar's days.

## 4. Parameters of an account

**Holdings** are the latest holdings snapshot (≤ `YEARLY_STALE_AFTER_DAYS` = 400 days old), scaled to today's value:

- v_h = today's value × h's share of the snapshot;
- uninvested cash is a holding of class cash with no fund charge;
- with no snapshot, the whole account is one holding of unknown ("mixed") make-up.

**Exposure** e_h is fractions by asset class (§1 for the source).

**Expected return of a holding:** μ_h = Σ_c e_h,c · μ(target, c), where μ(target, c) resolves
`return.expected` for the holding's fund, account, provider, type and asset class c. The range
combines the classes' ranges the same way.

**Volatility of a holding:**

- If every class resolves to the same fund-, account-, provider- or type-level record, σ_h is that
  value.
- Otherwise σ_h² = Σ_c Σ_d e_c e_d σ_c σ_d ρ_cd, with ρ_cc = 1 and ρ_cd = `correlation.assetClasses`.

**Correlation between two holdings,** implied by their exposures:
ρ_hk = eₕᵀ R e_k / √(eₕᵀ R eₕ · e_kᵀ R e_k), with R as above.

**Account figures,** by weights w_h = v_h / Σ v:

- μ_a = Σ w_h μ_h;
- σ_a² = Σ_h Σ_k w_h w_k σ_h σ_k ρ_hk;
- fund charge f_a = Σ w_h f_h.

**Charges** a year = V × (f_a + platform rate) + flat fee.

**A researched fee schedule** is for the whole account too. With *W* = V ÷ *s* (*s* your share of a joint
account, §2; 1 on any other), its tiers are applied to *W* and its cap to what they come to, and the
platform rate is that fee ÷ *W*. So half of a joint £200,000 whose fee is capped at £100 a year pays £50.

**A flat fee** is what the provider charges the whole account. On a joint account it counts in your share
(flat fee × *s*, §2), as V does, in every figure below. In every forecast (§§5–8, 16) a twelfth of it is taken
at the end of each month, after that month's money in and growth, and never more than the account then has:
flat_t = min(flat/12, max(0, V)). So an account it empties stays at nothing, owes nothing to later months,
and takes nothing from another account. The fee is the same pounds each year: it is not raised.

**Combined portfolio** (market and pension accounts, `poolStats`): the same sums over every holding
in every account, weighted by value.

**Terms** (`terms.jsonl`; `shared/terms.ts`, `analytics/terms.ts`). An account's terms are its
rates, its limit and a card's minimum payment, as each document gives them on its date.

- **From a reading:** the credit limit (or overdraft) and the one rate every reading gives, read as
  what the account's type makes it (an AER is interest paid to you; a card's rate, its purchase
  rate; a loan's, interest charged), with every rate in detail when the reading keeps everything.
  The same terms already given for the account that day are not kept again.
- **The latest** of each part comes from the latest document that gives it: the rates, the limit
  and a card's minimum payment, each with its date and document. A screenshot showing only the
  limit does not hide the rates the statement before it gave. **How they changed:** the limit, and
  each kind of rate's standing rate (the one with no end, else the first), each time it differs
  from the one before.
- **Ending:** a rate among the latest rates whose last day (`until`) is within 60 days
  (`TERMS_ENDING_DAYS`) is shown on the account's page with what applies after it (the standing
  rate of its kind, when the document gives one), or as ended once past. On an open account, one
  that has not ended is an alert on the overview.
- **The rate projections use** (the interest row above): the first interest rate a year (not a
  monthly one) still running on the projection start date, from the latest document dated on or
  before that day that gives a yearly interest rate. When every one has ended
  (a boost, a fixed term), what follows is not known from the documents, and the next source
  stands in, its basis saying which rate ended when.

**Debts** (`analytics/debts.ts`). What a debt costs and what you pay on it:

- **Rate** (`debtRate`), a mortgage's: your own `mortgage.rate` record, then the rate its latest document
  gives that is still running, then the rate on the account, then an agent's `mortgage.rate`, then its
  fallback. A loan's or a card's: its document's (a card's is its purchase rate), then the account's,
  else not known.
- **Payment** (`debtPayment`): what you usually pay a month, in your share: the middle one (the lower of
  two) of the months with a payment among the last 3 whole ones. A month with no data does not thin it, and
  a lump sum does not swell it. Money in on a card under a category of spending or income (a refund,
  cashback) is not a payment. The rows are the debt's own when it has any then, else the payments your
  other accounts mark as its, or, for your only open mortgage, those categorised as mortgage payments. It
  also says whether those payments are spending in your cash flow (§14) or transfers. Not known with less
  than £1 paid.

## 5. Projection (`analytics/model.ts`, `simulate`)

The projection runs month by month, t = 0…T−1, in nominal pounds.

**Growth factors:**

- g(x, t) = (1+x)^(t/12);
- the monthly factor of an annual rate is m(x) = (1+x)^(1/12);
- median annual growth: μ̃ = e^m − 1 with m = ln(1+μ) − s²/2 and s² = ln(1 + σ²/(1+μ)²).

**Each market or pension account a:**
V_a ← (V_a + c_a·g(γ_c, t) + x_a·g(γ_c, t)) · m(μ̃_a) · m(−f_a) − flat_{a,t} (§4)

- c = personal contribution; x = external money; γ_c = contribution growth.

**Cash** (current, savings, cash ISA, Premium Bonds, cards):
C ← C · m(i) [if C > 0] + income·g(γ_s, t)·… − other spending·(1+adj)·g(γ_p, t) − Σ personal contributions − Σ mortgage payments

- i = the balance-weighted rate of cash accounts;
- γ_s = pay growth; γ_p = spending growth; adj = the spending slider.
- **Other spending** is the period's spending less what of it went on the mortgages below
  (`mortgageInSpending`): rows that name one of them, or a mortgage since closed, and rows categorised as
  mortgage payments that name none (with another open mortgage whose payment is not known, only as much of
  these as the known ones take). So a payment is counted once, and a lump sum is not repeated every month.
- **Mortgage payments** are fixed in pounds: they do not grow with prices and the slider does not move them.

**Other buckets:**

- Property: P ← P · m(g_property).
- A mortgage whose payment is known (§4, "Debts"), and is more than its interest, is paid down:
  D ← min(0, D·(1 + r/12) + repayment). What comes off cash is what comes off the debt with its interest:
  in the last month only what is left, and nothing after it.
- A mortgage whose payment does no more than cover its interest is held flat, and goes on being paid.
- Other debts, and a mortgage with no known payment: held flat (repayments stay in spending).

**Display:**

- Each point in today's money = nominal ÷ (1+π)^(t/12), with π = inflation.
- The central line is the sum of each account's median path.

## 6. Ranges (the moment recursion)

For the combined portfolio with monthly contributions C_t (all money in), the two
moments evolve exactly for independent lognormal monthly returns:

- W_{t+1} = (W_t + C_t)·G;
- E[G] = a₁ = m(μ)·m(−f);
- E[G²] = a₂ = a₁²·e^(s²/12);
- E[W_{t+1}] = (E[W_t] + C_t)·a₁;
- E[W²_{t+1}] = (E[W_t²] + 2C_t E[W_t] + C_t²)·a₂.

**Flat fees** come off after that, F_t = Σ_a flat_{a,t} (§4) over the accounts that have one:

- E[W − F] = E[W] − F; E[(W − F)²] = E[W²] − 2F·E[W] + F²;
- each such account's own expected value is followed beside the portfolio (its money in, its own m(μ_a)·m(−f_a),
  less its fee), to know when it has too little left to pay: its fee is then what it has;
- a portfolio whose expected value they empty is at nothing, with no spread, until more is paid in.

**Uncertainty in μ itself** is integrated by 3-point Gauss–Hermite quadrature:

- δ = (μ_high − μ_low) / (2 × 1.2816), reading the range as its 10th–90th percentiles;
- nodes μ ± √3δ with weight 1/6 each, and μ with weight 2/3 (an account followed for its flat fee moves by
  the same ±√3δ);
- the moments are mixed with those weights.

**Percentiles** come from a lognormal with those moments (Fenton–Wilkinson):

- σ² = ln(E[W²]/E[W]²);
- median = E[W]/e^(σ²/2);
- p10 = median·e^(−1.2816σ); p90 = median·e^(1.2816σ).

**The saving estimate's error** grows linearly: sd_cash(t) = se × t. It is combined with the
portfolio's spread assumed independent:

- down = √(min(p50 − p10, I)² + (1.2816·sd_cash)²), with I the central value of what is invested: it can lose
  no more than all of it, so its own low end is never below nothing;
- up = √((p90 − p50)² + (1.2816·sd_cash)²);
- band = central − down … central + up.

This is checked against a seeded Monte Carlo in `tests/model.test.ts`: means within 1.5%, spread
within 5%, percentiles within 3–6%.

## 7. Retirement

- Retirement date = date of birth + retirement age (Settings).
- T = months to it.
- Pension pots (pension accounts only) are projected as §5 projects them, each on its own median path:
  - start = its pot today;
  - C_t = (personal + external monthly) × g(γ_c, t);
  - each pension's flat fee (§4) comes off at the end of each month, from that pension alone: one it empties
    takes nothing from the others, and one with nothing in it and nothing going in pays none.
- The middle is the sum of those paths. So £10,000 with no growth at £1,200 a year, beside £10,000 growing 10% a
  year with no fee, is after 20 years the £67,275 the second reaches alone.
- The range is the spread of the pensions as one portfolio (§6) around that middle:
  p10 = max(0, middle − (p50 − p10 of §6)); p90 = middle + (p90 − p50 of §6).
- Pots in today's money: p ÷ (1+π)^(T/12).
- Income a year = pots × `withdrawal.rate`, rising with inflation (so constant in today's money).
- **State Pension:**
  - your latest forecast (today's money), whichever is newest:
    - HMRC's: a `state-pension-forecast` record, read from your gov.uk forecast;
    - one you recorded: a `pension_income_forecast` figure on the State Pension account (a forecast
      has no balance to carry it), or a balance with `annualIncome`;
    - of the same day, the income you typed comes first, then HMRC's, then a document's: £11,800
      typed beside HMRC's £12,006.75 is £11,800;
  - else the full new State Pension for the current tax year (52 × weekly rate, UK tables);
  - from the start HMRC last gave in a forecast, else your State Pension age by the legislated
    timetable (`statePensionDate`). Only HMRC's forecasts say when, so a newer income you recorded
    changes the amount and not the start: £11,900 typed days after HMRC's £12,006.75 from 1 June
    2058 is £11,900 from 1 June 2058.
  - HMRC's forecast is shown in full beside it: per week, from when, the qualifying years so far
    and those it assumes, the years needed for any State Pension, and whether it is the most you
    can get, as the page says.
- **National Insurance record**: each tax year as HMRC's page last showed it (`ni-year` records,
  the latest `asOf` per year), newest first, with a year that is not full given with the voluntary
  contribution that fills it and the day to pay it by. Nothing is worked out: the costs and dates
  are HMRC's.
- DB pensions: the yearly income each open one's newest document gives, on a balance or, with none, as
  its `pension_income_forecast` figure. A statement of £8,400 a year and no transfer value counts £8,400.
  A yearly income you typed comes before a document's of the same day: £8,500 typed beside a forecast of
  £8,000 is £8,500 (`yearlyIncomes`; a State Pension's too).
  - The age its scheme pays from is yours to add on the account (`pension.payableAge`). The total here is a
    year's once all are paid; Planning's drawdown starts each at its own age (§23).
  - How it rises until then (`pension.revaluation`) and once it is paid (`pension.increases`) are yours to add
    there too. This total is each statement's amount as it is, with neither rule in it: only §23 follows them.
- Tax-free cash: 25% of each pot, up to the Lump Sum Allowance (UK tables).

## 8. The cost of charges

For an account with value V₀ and contribution c a month, over M months (to retirement, or 10
years), both paths grow at the median:

- with charges: V ← (V + c)·m(μ̃)·m(−f) − flat_t (§4);
- without charges: V′ ← (V′ + c)·m(μ̃).
- Drag = V′ − V, shown in today's money: ÷ (1+π)^(M/12).

## 9. Balances and estate value

**Ledger accounts** (`analytics/balances.ts`):

- Anchors are statement or screenshot balances and end-of-day running balances. One stands for
  each day:
  - A balance is a day's close unless it says when it was seen (`at`): a screenshot's capture
    time, or when you gave a balance for that same day. A screenshot that does not say is some
    time that day.
  - An imported balance with no time of its own (not a screenshot) is no close when it was
    recorded on its own day and a row of that day came from another document: a statement
    downloaded during the day ends at its last row so far, and the row it lacks may have come
    after it. It was seen by the time it was recorded (`createdAt`, `recordedOnItsDay`), so the
    day's running close (24:00) outranks it, and for gaps it is a balance seen mid-day. With every
    row of its day it stays the day's close. It is known only from when it was recorded: one
    downloaded during a day and imported on a later one is still taken as that day's close.
  - Of two that both say when, the later stands for the day; a close is the latest.
  - Otherwise, or at the same moment, the stronger: a statement's or your own balance, then a
    screenshot's, then a running balance. A figure you typed while reviewing an import
    (`enteredBy: "user"`) is your own balance, whatever document it came with.
  - A day closes where its printed balances end: each row's balance − its amount is the balance
    before it, and the close is the one balance no row of the day starts from.
  - That holds whatever order the rows are stored in, as when two statements that overlap by a day
    each add some of its rows. When the chain shows no single end, the day's last row with a
    balance stands in.
- A transaction counts from its own date, with one exception (`ledgerDates`): a row printed on
  one statement but dated on or before the previous statement's close counts from the day after
  that close, since that closing balance did not include it.
  - Cards print a payment made on or just before the closing day on the next statement when it
    posts late.
  - Only when every such row of that statement is within `LATE_POSTING_DAYS` = 7 of the close; a
    document with older rows spans several periods and its rows keep their dates.
  - The same holds for an export or other import without a statement close of its own (such as a
    card's activity CSV, which carries transaction dates and no closing balance) that continues past
    a statement's close: when every row it added inside the statement's period (between the
    previous strong anchor and the close) is within `LATE_POSTING_DAYS` of the close, and leaving
    those rows out makes the statement's closing balance add up to the penny, they count from the
    day after the close (if more than one such import is eligible, an unambiguous single one that
    closes the difference is moved, or all of them together when their sum closes it).
  - Rows with a printed running balance keep their dates: the balance pins them.
  - Only the balance engine uses this day; the transaction's own date is unchanged everywhere else.
- balance(D):
  - with an anchor on or before D, balance(D) = anchor + Σ tx in (anchor, D];
  - otherwise, rolled back from the next anchor;
  - with no anchors, Σ tx ≤ D, flagged estimated.
- **What it rests on** (`basis`, for ledger and market accounts alike): the anchor it is worked out
  from, its day and kind (a statement's or your own balance or valuation, a running balance, a
  screenshot's, or a rough one you gave), marked `after` when worked back from a later one. A
  value between two valuations of a market account also names the next one (`to`), and says when
  published prices shaped it (`prices`). A running sum of rows with no anchor, or a closed
  account's £0, rests on none.
- An account whose interest its documents do not list as movements (a student loan,
  `interestUnrecorded`) has every balance but a statement's own day flagged estimated: worked out
  from its movements (instalments lent and fees paid), it leaves the interest out. Its documents
  give the interest only as a total for the tax year so far (`taxYearInterest`), which the gap
  check uses (**Gaps**).
- Prefix sums and binary search make each lookup O(log n).

**Market accounts:**

- Anchors are valuations. External flows move the value (contributions, employer, relief, bonus,
  withdrawals, transfers).
- **Investments alone.** A valuation with no cash on it whose own import recorded a holdings
  snapshot that day, with no cash either, whose holdings add up to it within £1, is the funds
  alone: a holdings page whose total leaves the cash out. It stands for the value plus the cash the
  account held that day: the nearest cash figure within 31 days (a balance's `cash` or a
  snapshot's), carried to the day by the account's rows between; with none, nothing. The figure
  is kept as the document gave it.
- **Flows a valuation already holds** (`insideValuations`): a valuation that states what was paid
  in, more than the flows up to its day, holds the flows just after it that make up the difference
  to the penny, within 31 days. They count from the valuation's day, not their own: a contribution
  taken from March's pay is in a statement of 5 April although the provider invested it on 7 April,
  and adding it again after the statement would count it twice. Only when the flows go back to the
  start (§12), so that "the flows up to its day" is everything.
- After the last valuation: the valuation + the flows since. Nothing grows, and nothing is flagged,
  unless its holdings have prices published since (**After the last valuation**, below).
- **Between valuations** (a day after one valuation V₁ on d₁ and before the next V₂ on d₂, not a
  rough figure you gave): flagged estimated, and meeting both valuations exactly. The first of
  these that applies (`analytics/prices.ts`):
  1. **Holdings path.** What its holdings were worth on the day at published prices:
     H(t) = Σ units(t) × price(t) + cash(t), from a holdings snapshot (the one nearest d₂ that
     works).
     - Units: the snapshot's (or its value ÷ that day's price, when it gives values alone), less
       the units each trade after t bought (plus those it sold), up to the snapshot; after it,
       the trades between. A trade's units are the number it begins with ("Purchase 20 …",
       "12 EXAMPLE ETF Del 25.10 …"). It is a trade of the holding whose name its words share most,
       among those whose published price that day is within 15% of the trade's own (|amount| ÷
       units); else none, and there is no path.
     - Cash: the snapshot's, or a balance's of that day or the next, carried by every row on the
       account (contributions, trades, fees, income).
     - Prices: research of kind `instrument.prices` for each holding, the last on or before the
       day. A series quoted in another currency is turned into pounds price by price, each at the
       rate published for its own day (§2), or at most 31 days before it. A price
       with no such rate is left out: at the one rate in Settings it would value the holding wrongly.
       A fund with any prices in pounds goes by those alone. An account in another currency has no
       path. Holdings with no prices may be at most 5% of the value. Good from the latest first
       price of its holdings and back until a holding would be walked below none (2% slack, for
       units worked out from values), to the earliest last price.
     - value(t) = H(t) + r₁ + (r₂ − r₁) × (t − d₁) ÷ (d₂ − d₁), where rᵢ = Vᵢ − H(dᵢ): what the
       path is short of each valuation (charges, the provider's own prices), shared out by days.
  2. **Price index.** With no path, when its holdings' prices cover the days: I(t) =
     (cash + Σ value_h × price_h(t) ÷ price_h(S) + unpriced × that same move) ÷ total, weighted
     by a snapshot S's values (at least half of them priced, cash counting as priced). In the
     account's own currency: a dollar account moves as its funds' prices in dollars did, and what
     the exchange rate did comes in once, when its value is put in pounds.
  3. **Neither:** I(t) = 1.

  With an index, value(t) = V₁ × G(t, d₁) + Σ flows f on (d₁, t] × G(t, d_f), where G(t, s) =
  I(t) ÷ I(s) × e^{g (t − s)}, and g is the one steady daily rate (within ±2%) that makes it come
  to V₂ on d₂ (bisection). With no such rate, what is left at d₂ is shared out by days. Money
  grows only from the day it arrives: a contribution mid-way gets none of the growth before it.
- **After the last valuation** (`forwardValue`), with prices published since for the account's latest
  holdings snapshot: what it held then at those prices, always flagged estimated, with the day of the
  snapshot (`estimatedFrom`). It is worked out on each reading and never recorded, so the account's
  latest data, its history and its return (§12) are still the valuations'.
  - value(t) = V + Σ_h (units_h(t) × price_h(t) − worth_h(v)) + the money moved in or out since v,
    V being the last valuation, on day v. When the snapshot is of that day, worth_h(v) is its value
    there, so this is Σ units × price(t) + cash. t is today at the latest.
  - Units follow the trades recorded since (`tradeOf`), and their cash with them; income and fees
    since are added. Something bought that the snapshot does not hold changes nothing: cash became a
    holding, at what it cost.
  - From the day of a sale that cannot be followed (no units given, of something neither in the
    snapshot nor bought since, or of more units than were held by then), a split or another corporate
    action, there is no estimate, and the valuation stands. What is held from then on is not known: the old units would count what was sold
    beside the money it was sold for.
  - price_h(t) is the last published on or before t, after v, and at most 7 days before t
    (`forwardStaleDays`: weekends and holidays). In the account's own currency, as for the price
    index: a price in another at the rate published for its own day (§2). A holding with no such
    price stays as it was valued.
  - A series more than 5% from what a unit was worth in the snapshot (`standInFrom`) is another share
    class's: only how it moved is used. Two prices running more than 1.4 times apart (`runWithin`) are
    a split, or pence beside pounds: nothing from there on is used.
  - The valuation alone stands on a day when the holdings with a fresh price, and the cash, are under
    half of V; when a snapshot of another day than v does not come to V within 5%; and after a rough
    figure you gave.
- Before the first valuation, flagged estimated:
  - with a holdings path good back to the day: H(t) + (V₁ − H(d₁)), never below nothing;
  - else with a price index covering the days: (V₁ − Σ flows f on (t, d₁] × I(d₁) ÷ I(d_f)) ×
    I(t) ÷ I(d₁);
  - within 45 days, rolled back by the flows since;
  - further back, when the flows go back to the account's start (§12, **Paid in**):
    contributions + (growth at the first valuation) × elapsed fraction since the first flow, never
    below nothing (gains taken out can come to more than went in);
  - otherwise rolled back by the flows since, as if nothing grew. The data starts part-way
    through the account's life, so it was not empty when the first flow arrived: an ISA export
    that opens with cash in hand and funds already held;
  - a rolled-back value is never below nothing.

**Known from its opening** (`confirmedFromOpening`, ledger and valued accounts alike): an account
opened (`openedOn`) before its first data, with stretches you confirmed nothing is missing from
(`coverage.json`, §3) — and, for a ledger account, its committed statement periods — covering every
day from its opening to the day before its first data, has data from its opening. Its balance on
those days is rolled back from its first data as above, with nothing between: a new account whose
first balance is £0 held £0 from its opening. Before its opening it adds nothing. Coverage short of
its first data changes nothing.

**Approximate figures** (a balance you gave roughly, `approximate: true`):

- used only when dated after all of the account's real data (its last transaction and last real
  balance); dropped once real data reaches past them;
- balances computed from one are marked estimated;
- never counted as data for "last updated", staleness or gaps.

**Gaps:**

- Consecutive usable anchors with anchor_b ≠ anchor_a + Σ tx in (a, b] − interest(a, b), each
  transaction on the day it counts from.
- interest(a, b) is the interest the documents say was added between them, on an account whose
  interest is not listed as movements (`interestUnrecorded`, a student loan), from each balance's
  `taxYearInterest` (the total added in its tax year up to its day):
  - both in one tax year: b's total − a's, when that is not below nothing;
  - a before b's tax year began (before 6 April): all of b's total;
  - otherwise, or without b's total, or on any other account: nothing.

  A screenshot's balance adds up (below) with the same interest counted.
- Usable anchors are the strong ones (not screenshots or approximate figures), and each weak one
  that adds up exactly (`usableAnchors`).
- A balance seen mid-day (`at`) is strong only when every row of its day shows a time no later
  than it. A row with no time, or a later one, may follow it, and would look like a gap.
  - So is an imported balance recorded during its day without every row of it (above).
  - Its day's balance(D) is still that balance: rows of the day after it are not added.
- A weak anchor (a screenshot's balance, or one seen mid-day) on day D is usable when the usable
  anchor before it (or, before the first, the strong one after it), carried by the rows between,
  comes to it exactly:
  - at the close of D: it stands for D;
  - otherwise at the close of D − 1, as when it was seen before the day's rows posted: it stands
    for D − 1.

  One that adds up neither way is left out, as before. It may have been seen before rows that
  were still to post, so it never shows a gap by itself.
- `between` (used by proposals, AGENTS.md §5) still takes only the strong anchors.
- The difference is what is unexplained.
- The strong anchors either side of a day (`between`): the last one before it and the first on or
  after it, and what is unexplained between them. A proposal that takes away a move inside the
  account (§ "Proposed fixes" in AGENTS.md) must leave that at nothing.

**Linked and closed accounts** (`analytics/handover.ts`, Settings → Data health, each account's page):

- **What carried over.** An account that carries on from another (`continues`, from day *F*)
  starts from what the other ended with: closing = balance(older, *F* − 1), opening = the newer
  one's balance at the start of *F* (`openingOn`: its close on *F* less the rows that count on
  *F*). They add up when opening = closing to the penny; otherwise the difference is unexplained,
  a statement or a row missing on one side, and the Overview warns. With no balance on one side,
  or a valued account (it moves with markets), it is not checked.
- **Closed with money in it.** A closed ledger account whose balance at the end of its closing day
  is not £0, and that no account carries on from: nothing shows the money leaving, so it drops out
  of the estate the day after. Data health lists it (held or owed, and whether the balance is
  estimated), and the Overview warns.

**Shares in a company** (`companies.json`, `analytics/companies.ts`). Your shares in a company that
is not listed count in the estate on their own account (an "other asset"), at the account's latest
balance. Each valuation is recorded as one of its balances, dated, its note saying how it was worked
out; an "other asset" is valued yearly, so it asks for a newer one after 400 days:

- **Book value** (`net-assets`) = its net assets on its balance sheet × your shares ÷ the shares
  of every class it has issued, as at the balance sheet's date, never below nothing (net liabilities
  value the shares at £0). It assumes every share ranks alike for capital, as its confirmation
  statement says when it does. It is what the company is worth on its books, not what anyone would
  pay. For a company whose books are kept here, its filing sheet offers it at each period's end, from
  its net assets in whole pounds, for one class of share you confirm is its only class, saying what it
  leaves out (a loan it owes you, counted in full beside shares at nothing; share capital not paid), and
  records it only when you click (§22, "Filing the accounts").
- **Yours** (`yours`): a value you give.
- **Its dividends**: each voucher (a `dividends_paid` figure naming it) with the bank credit that
  paid it (the same amount to the penny, within 10 days, naming it; the rule of §11), then its
  dividend credits no voucher accounts for. Only credits into your own accounts: a payment out of
  the company's own account is the company's.

**A company's own accounts** (`Account.companyId`: its bank account, its card) are never in the
estate, nor in any other figure of yours (§14, the tax pages, coverage, staleness, FSCS): their money
is the company's. Such an account never has `includeInNetWorth` (every write refuses it), and the
store leaves company accounts and their rows out of everything it lists for you (ARCHITECTURE.md,
"Company accounts"). The shares you hold in the company are yours, on their own account, as above.
A company account's balance is worked out by the same rules, over its company's accounts alone, for
its own page (`analytics/company-accounts.ts`).

**A director's loan** (`director_loan` accounts, `analytics/director-loan.ts`). What a company of
yours owes you, on an account of yours the company names (`Company.directorLoanAccountId`). It is a
ledger account whose rows are worked out, never stored (`directorLoanMovements`): for each row of
yours marked as money with that company (`company.id`) as paid for it or a loan (`as` ∈ {`paid-for`,
`loan`}) whose mark counts (§14, "Money with your company": the one test every figure uses), one
movement

- on the row's own date, with id `dlm_` + the row's own hex (stable: the account page lists each and
  links to its row);
- of amount m = −(the row's amount): money out of your account (a cost of the company's you paid, or
  money you lent it) grows what it owes you; money in from it (a refund of such a cost, or a
  repayment) shrinks it. A paid-for row of money in is a refund of a cost you paid for it.

The balance engine reads these as the account's rows, and the balances you record on it (the director's
loan figure in the company's filed accounts) as its anchors, by the ledger rules above:
balance(D) = anchor + Σ m in (anchor, D]; before its first anchor, rolled back from it; with none,
Σ m ≤ D, flagged estimated. So its staleness (yearly: 400 days), gaps, the days the estate is known
on, incomplete stretches and its chart come from the engine as for any account. A director's loan no
company names has no movements. Positive, it is an asset in "Property & other" (beside your
shares in the company; illiquid); negative (you owe the company) a liability, as any balance's sign decides. In
projections it earns the rate you set for it (your `interest.rate` record scoped to this account or
to director's loans, never a global or provider one; else the account's rate), else nothing (a
labelled fallback).

**Once the company keeps its books here**, the movements are its ledger's postings to the director's
loan instead (§22, "The director's loan from the books"): your marked rows (or the company's own rows
linked to them), and what only the books know (a journal on the loan, a company row coded to it).

**Nothing counts twice.** The marked row stays in its own account's balance and counts in none of your
spending or income (§14), and the loan gains its movement: the row and its movement sum to nothing, as
the two legs of a transfer do. With no anchor on the loan, every other account's balance on every day
is the same with or without the marks, and the estate differs by the loan's balance alone: marking a
row moves value between two of your accounts (what was spending becomes what the company owes you)
and never makes or loses any. An anchor on the loan sets its level from that day (the figure in the
accounts is what the company owed you then), and a gap shows where the movements you marked do not
add up to the next one.

**Warnings** (Data health, the Overview's alerts and the account's page; `directorLoanWarnings`,
UK_RULES.md "Companies"), on the account's balance today and the most you owed the company on any day
of this tax year so far (the engine's balance each day from the tax year's start):

- balance < 0 (you owe the company): if it is a close company and you are a participator, its
  Corporation Tax under CTA 2010 s455 on what is still owed 9 months and a day after the end of the
  accounting period it was borrowed in, at the dividend upper rate of the tax year it was borrowed
  (`s455Rate`: 25% before 6 April 2016). What you owe is split by when you borrowed it (`owedLots`):
  on each day the loan moved (a movement's or a recorded balance's) and today, the engine's balance;
  a day it goes further below nothing is borrowing that day, a day it comes back up pays off the
  oldest borrowing first, and what was owed before the first such day has no known date. Each
  tax year's borrowing is said with its rate; the undated part with the table of rates. The warning
  also gives s458 (relief on repayment: none due if repaid by then; repaid later, reclaimed no sooner
  than 9 months after the end of the period of repayment, within 4 years of the end of its financial
  year), s464ZA (repaying and borrowing again) and ITTOIA 2005 s415 (a loan written off is taxed as
  your income). The company's year end is not known here, so no date is worked out;
- most owed > the beneficial loan threshold for the tax year (`beneficialLoanThreshold`, from its
  table: £5,000 to 2013/14, £10,000 from 2014/15): a taxable benefit unless you paid interest at the
  official rate, with Class 1A National Insurance for the company (ITEPA 2003 s180).

**Estate value on D:**

- Σ over included accounts of balance(D) in GBP (manual FX). Included accounts are yours only.
- A balance's sign decides assets or liabilities: an overdraft is a debt; a card in credit is cash.
- Before an account's first data it adds nothing, so a total on D can leave accounts out.
- **Pay owed is never in it.** Pay earned on timesheets and not yet in the bank (§17, "Earned
  pay") is shown beside the headline as pending: its estimated take-home (else its gross), and
  when it is expected. It counts once it arrives, as the bank balance it lands in.

**Known on D** (`estateKnownOn`): every included account with data has data on or before D, or
opened after D (`openedOn`), so it held nothing then. Accounts with no data at all don't count.
A balance other than zero on D also needs an exchange rate for its currency (§2).
An account known from its opening (above) has data from then.

**Changes on the Overview** (past 30 days, since the tax year began, past year):

- change = estate(today) − estate(then); pct = change ÷ |estate(then)|, none when that is 0.
- Only when the estate is known on *then*.
  - Otherwise there is no figure: an account whose data starts later would show its arrival as
    growth.
  - An approximate figure given today leaves every change empty until older data arrives.
  - A balance with no exchange rate on *then* or today leaves it empty too, and the Overview names
    the currency.

**Why the total changed** (`worthChange`, `analytics/worth-change.ts`; `GET /api/estate/change`). The change
between the close of a day `since` and the close of `to`, told apart into parts that add up to it to the penny.
The Overview shows it for each period above and for this month (since the close of the day before the 1st;
`changePeriods`), and for today it counts live readings as the headline does.

- It is worked out account by account over the included accounts, from the same balances the estate is. With V
  the account's balance in its own currency, r its currency's rate (§2) and share() your part of a joint one:

  share(V₁r₁) − share(V₀r₀) = Σ rows + Σ steps + growth + rates + joining or leaving

  - **Rows** are those that move its balance on days in (since, to], on the day each counts from
    (`ledgerDates`, `insideValuations`), at the rate for its own date. On a market account they are its
    external flows.
  - **Steps** (`steps`, ledger accounts): each balance less the one before it carried by the rows between.
    A step the next balance takes back to the penny (a screenshot from before the day's rows posted) is left
    out.
- **The parts** (`WORTH_CHANGE_LABELS`). The first three are the month's (§18, "Worth split"), by the same rules
  and names; its "rest" is told apart into the others:
  - **Left over** (`saved`): income less spending (§14), on the accounts in the total.
  - **Paid in from outside** (`fromOutside`): employer pension payments, tax relief and government bonuses.
  - **Transfers that don't cancel out** (`transfers`): every other row, set against its other side: the rows of
    its transfer group; else a row for the same amount within 10 days, one naming the other's account; for a row
    marked as money with your company, its director's loan's movement. Two sides that come to nothing are not
    shown. What is left says why: the other side is after or before the period, on an account that is not in the
    total, newer than the other account's latest valuation, or not on record; or the two were at different
    rates, owned in different shares, or not one amount.
  - **Investments and other values** (`market`): a market account's change less its external flows, less what
    your other accounts sent it with no row there (`unrecordedArrivals`, the month's rule too). Every value counts, with what
    it rests on: valued on two days, estimated between two valuations, at published prices, or live. The month's
    split counts only values that are the month's own, and leaves the others in its rest. One with no valuation
    since the period began moves by nothing, and is listed with the day it was last valued.
  - **Exchange rates** (`currency`): for a ledger account in another currency, its change in pounds less its rows
    and steps, each at its own day's rate; for a market one, `attributeGain`'s (§12). An account in pounds that
    holds funds priced in another currency has it in its value.
  - **Interest added to loans** (`interest`): what a loan's documents state (`statedInterest`, **Gaps** above).
  - **Accounts joining or leaving the total** (`coverage`): what an account held before the rows of its first day
    of data, when that is after `since`; less what a closed account still held when it closed. Carried on by
    another account (`continues`), the two cancel. An account opened with just what another sent it, to the
    penny, is a transfer. Accounts with no data by `to`, or no exchange rate, are in neither total and are
    listed at £0.
  - **Not explained** (`unexplained`): the steps nothing accounts for, each with its account and the two balances
    it is between. A step that comes to just what your other accounts sent it, with no row there, is a transfer.
    One that undoes a row with a double within 3 days names both: possibly one payment imported twice. The pennies
    left by rounding a joint account's rows are here too, said as such: they are no gap, so on their own they
    raise no warning and count no account to check. The line shows at £0 too.
- **Its days** (`period.label`) are those in (since, to]: with `since` the day before `to`, that one day. With both the
  same day there are none, and days you choose are named for the close they stand at ("End of 30 Jun 2026"). The named
  periods keep their own labels ("Since 2026/27 began", on 6 April too).
- **An approximation, said as one:** a missing statement's step falls on the day of the later balance, so a period
  that ends before it shows nothing unexplained yet.
- When the estate is not known on `since` the Overview's change stays empty (above); this still adds up, with
  the accounts that joined named.
- Invariants (`tests/worth-change.test.ts`, property-based): the parts add up to the estate's own change; every
  part to its items; no pence are left without a reason; and a balance out by *g* is unexplained by exactly *g*.

**Incomplete stretches** (`incompleteStretches`, the estate chart): the days the estate is not
known on, each with the accounts it leaves out. An included account with data leaves out the days
from its opening date (or, with none, from always: it may have been open before) to the day before
its first data; one whose data starts on or before its opening leaves out nothing. The stretches
split wherever the set of accounts left out changes. An account opened after the rest only
leaves out its own days, never the history before it. An account with data but no exchange rate
leaves out the days its balance is not zero.

- The chart includes both ends of the date range. Between them it samples daily through 120 days,
  weekly through 800 days and at month-ends for longer spans.
- The chart marks each stretch's sampled dates as partial ("No data yet for …", or "No exchange
  rate for …" with the currency), with no total line there: the areas show what is known.
- It draws a history from two sampled dates on which some account has data; otherwise it says
  there is not enough history yet.
- The headline says how much of today's value comes from estimated balances, and from how many
  accounts.

**Live readings** (`src/server/feeds/`; optional, only with a feed's key set). A live feed reads an
account's whole value (investments and cash), its holdings and what was paid in, from the
provider's API: every 15 seconds while the app is open, every 15 minutes in market hours, every 3
hours otherwise. Each reading is kept in the work area, with its checks.

- **Checks** (`checkReading`, `RECORD_RULES`). A reading counts unless:
  - its value is nothing when the last good one's was not;
  - it gives investments (over £1) but no holdings;
  - its value moved from the last good reading by more than max(£100, 10% of that value), beyond
    the change in paid in between (the cash movements are read again once first, in case money
    arrived) — unless the reading held back before it said the same, within max(£1, 1%): two
    readings agreeing make the move real.

  A reading held back is not shown, recorded or counted, and Settings → Feeds & market data says why.
- **Recorded** (`dueToRecord`, `recordIfDue`). A reading that counts is written to `data/` as a
  valuation (`kind: "feed"`, `at` the moment it was read, its cash and paid in) with its holdings
  as the day's snapshot, and committed without review:
  - the first of its day, unless its value and paid in are as the last recorded (a weekend);
  - the first from 21:00 UK time on a weekday, as the close;
  - in market hours (weekdays 07:00–22:00 UK time), when the last recorded is ≥ 55 minutes old.

  The holdings replace the feed's own snapshot of that day; a day with a document's snapshot keeps
  it, and gets none from the feed. Of the day's valuations, the latest stands for the day, as for
  any balance seen at a time (above).
- **Standing for today** (`liveOverride`). Today's value of the account is the latest reading that
  counts, in place of what its recorded data says, when:
  - it was read today, at most 60 minutes ago (`LIVE_FRESH_MS`);
  - it is linked to an open account in pounds, as the reading is;
  - no balance recorded today is later than it, and none is a close (a balance with no time).

  Then the estate value today (and its groups, and the Overview's changes, which compare with the
  recorded past), the account's value on its page and in Accounts, its sparkline's last point, and
  its value, paid in (when the reading has one) and growth on Investments use it, each labelled
  with the moment it was read and the recorded value it stands in for. Past days, charts, agents'
  digests and Ask keep the recorded values. Otherwise everything is as recorded.
- **Several feeds** stand for an account each (`liveOverrides`); when two read one account, the newer
  reading does. Only a feed listed in `FEED_IDS` is ever recorded: Trading 212's.

**Public prices and rates** (`src/server/feeds/market-data.ts`; opt-in). What is fetched is checked before
it is recorded as research (`MARKET_RULES`):

- **A price** quoted in a hundredth of its currency (GBp, GBX) is put in the whole. Each is compared
  with the one before it, and the first with the newest price known here: the last published, or value ÷
  units in the newest holdings snapshot that has it. Over 10 times it, or under a tenth, it is left out
  and said: a hundredfold is pence taken for pounds. With nothing to compare it with, or quoted in
  another currency than the prices recorded, none is taken. Today's is not: it is not the close yet.
- **A rate** is over 0 and at most 100 pounds, and within twice or half of the one before it: at first, the
  last published, else the one in Settings, else about what the currency is worth (`ROUGH_RATES`, for the
  European Central Bank's currencies: a check alone, never a rate anything is worked out at). With none of
  these, none is taken.
- A day already recorded is left as it is. New days are one record a month for each series.

**Stale accounts:** an open account whose latest data is more than `settings.staleAfterDays` old
(default 35), or `YEARLY_STALE_AFTER_DAYS` = 400 for accounts updated once a year (pensions with
an annual statement): a year plus a month for the statement to arrive
(`shared/accounts.ts`, `staleAfterDays`).

- An account's latest data is its newest transaction or balance, or the newest forecast on a State or
  final-salary pension, HMRC's or a document's, which has no balance (`analytics/balances.ts`,
  `lastUpdated`). A forecast on any other pension does not make the value of its pot newer.
- The same date drives "last updated" and the monthly update checklist, where a yearly account is
  up to date while its latest data is ≤ 365 days old.

## 10. Computed signals (Spending)

Deterministic rules with named thresholds (`SIGNAL_RULES` in `analytics/spending.ts`):

- **Change on the previous period:** the daily rate over covered days moved ≥ 10%. Both periods
  must be ≥ 50% covered.
  - The previous period is like for like (`previousPeriod`), so monthly bills fall the same way
    in both. From the start of a tax year, it is the same dates a year earlier. From the 1st of a
    month, it is the same days as many months earlier as the period spans (whole months when the
    period ends on a month's last day). Otherwise, it is the same number of days just before.
  - "Last 3 months" is this month and the two before, not a rolling 90 days, which would hold
    two rent payments one time and three the next.
- **Category trend:**
  - the last 3 months against the 9 before, as monthly averages over covered days (≥ 28 recent
    days, ≥ 60 base days);
  - a signal needs ≥ 25% and ≥ £20 a month of change, on a base of ≥ £30 a month. Refunds count
    against spending, so a category refunded more than was spent is down by more than 100%;
  - a category with nothing spent in it on covered recent days has stopped, and is down 100% (more, with a
    refund), only when all of these hold. Otherwise it has no trend:
    - nothing was spent in it on the recent days not covered either;
    - no account behind paid for it in the 9 months before. An account is behind when it is not closed and its
      own data covers < 90% of the recent days: what it paid since may be missing;
    - at least one payee in it is overdue: paid in ≥ 3 different months of the 9, with the days since the last
      payment > 1.6 × the longest gap between two days it was paid in the 9. Each payee is checked by itself, by its
      name in any case, or the name cleaned from the description when it has none. A row that names no one
      ("Outgoing transaction") is left out. So yearly bills to different payees never show as stopped, a quarterly one
      only once it is about 8 weeks overdue, and a monthly one as soon as the 3 months hold no payment;
  - the four that moved by the most pounds a month are given, the most first. Categories that moved
    by the same amount are in alphabetical order of their ids.
- **Regular payments** (`RECURRING_RULES` in `analytics/recurring.ts`):
  - same payee on the same account, over the last 730 days, on ≥ 3 distinct days. Yearly ones are looked for over
    the last 1,490 days (730 and two intervals of 380), the last of them within 730: three are two years apart, so
    730 days would hold them on the day of the third alone;
  - a bill that comes as *k* payments on one day (two lines on a phone bill) is priced by the day's total, where *k* is
    the median number of payments on the last three days it was paid. Days with another number (a payment taken
    twice, or something bought besides) are left out of its price. With *k* = 1, or fewer than 3 days of *k*, each payment
    is priced by itself;
  - a payee paid from one account after another (runs overlapping by ≤ 7 days, as when a
    subscription moves to a new card) is one group; paid from two accounts at once, one per
    account;
  - interval median in a cadence band; ≥ 60% of intervals within ±max(3 days, 35%);
  - amounts steady (median spread ≤ 25%, or the last three equal), in the currency they were charged in: the
    one the merchant charged a card abroad, when every payment has it, else the account's. In pounds a flat $10 a
    month would change price whenever the dollar moved;
  - active while the last payment is at most 1.6 median intervals old;
  - next due 1, 3 or 12 calendar months after the last payment when monthly, quarterly or annual, on the same day
    of the month. When the last was on a month's last day, it is the latest day of the month among the last three
    payments, or the month's last day when that is sooner (31 January, 28 February, 31 March). Weekly and
    fortnightly payments are next due the median interval after the last, and so are those as often as monthly
    whose median is whole weeks, with most intervals within a day of it;
  - a monthly payment costs 12 a year. One whose median is whole weeks, as above, costs 52 weeks' worth: 13 a year
    when it is paid every four weeks, averaged over 12 months. One on a weekday of the month (the first Monday,
    the last Friday) is mostly 28 days apart too, but costs 12: it is one when the intervals of 35 days, less those
    of 21, are more than 1 in 8 (each ± 1 day). A four-weekly payment a week late gives one of each, and a missed one
    gives 56. When the median is 35, those of 28 less those of 42 are counted instead. Until it has an interval
    of 35 days, which can take four, a payment on a weekday of the month is counted as four-weekly.
- **Price change:** first and last amounts differ by > 3%, and the last three are equal.
- **Habit:** ≥ 6 purchases in a category in the last 30 days (≥ 25 of them covered).
- **Weekends:** the weekend daily average is ≥ 1.5× the weekday one.
- **Small purchases:** ≥ 20 of £10 or less.
- **Cash:** withdrawals > 10% of spending.
- **Uncategorised:** > 8% of spending.
- **Top category:** > 25% of spending.

**Agreements** (`agreements.json`; `shared/agreements.ts`, `analytics/agreements.ts`). An agreement
is what an offer, contract, payment plan or student finance award says will be paid: a schedule of
payments due, each a date and an amount, paid by you, to you (`direction: "in"`), or by a loan for
you (`accountId`, `paidBy`).

- **Its payments:** money out of an everyday account (not an investment or pension) whose
  description, or the merchant or payer its source gives, names its counterparty or one of its
  other names, as whole words.
  - **Paid to you:** money in to an everyday account other than the one that lends it, for exactly
    a payment's amount within 7 days of its date (`AGREEMENT_RECEIPT_DAYS`): the bank seldom names
    who sent it. Filed under its category (borrowing: a transfer from the loan, which is named as
    the other side) with its counterparty as the payee. The loan's own row for the same instalment
    takes the category too.
  - **Paid by a loan for you:** money out of that loan's account, the same way (a Tuition Fee
    Loan's fees on the student loan).
  - **Paid for you outside your accounts** (`paidBy` with no `accountId`): none of your payments is
    one of its.
- **A scheduled payment** is one of those within 45 days either side of a due date
  (`AGREEMENT_PAYMENT_DAYS`), for that payment's amount or within a tenth of it
  (`AGREEMENT_PAYMENT_TOLERANCE`): an advance taken off an instalment, or a small charge added to
  one, still makes it that instalment. One made before the agreement was (`agreedOn`, when known)
  is not: last year's bill paid a month before this year's first instalment.
- **Filing** (the categoriser's step 3b): a scheduled payment takes the agreement's category
  (`categorisedBy: "agreement"`). Its payee is worked out as any other's, so it groups with the
  payments to the same payee before and after the agreement. It comes after your rules, transfers
  and wrapper flows, and before the merchant list, which knows a name but not what it was paid
  for. When an agreement is added, the scheduled payments already recorded are filed the same way,
  except one you, a rule of yours or a transfer link categorised.
- **The check** pairs payments due with payments, across all your agreements at once, so two never
  share one (a tenancy and its renewal): pairs of exactly the amount due first, then the fewest
  days apart, then the nearest amount; each payment pairs once. A payment due with none is *not due
  yet* before its date, *due* for 45 days after it (7 for one paid to the penny), then *no payment
  seen*. With none found, what its document says comes first: *paid, says its document* (before your
  data begins, say) or *cancelled*. A paired payment that differs from what was due shows the
  difference.
- **Other payments:** those to its counterparty in its category that no agreement's payment due
  pairs with, from when it was agreed (its start, if that is not known; its first due date, if
  earlier) to 45 days after its end (or its last due date, if later), as a charge after a let comes.
  None for one known only by its exact amounts.
- **Paid** is the paired payments and the other payments added up. Its total is the document's,
  shown beside it; nothing is worked out from the two.

**Payees** (`shared/merchants.ts`, `paymentParts` and `cleanPayee`). A payment worded with the other
party inside other words gives that party, and its reference is kept apart:

- Santander: "BILL PAYMENT | STANDING ORDER | THIRD PARTY PAYMENT MADE VIA FASTER PAYMENT TO *name*
  REFERENCE *ref*", "FASTER PAYMENTS RECEIPT REF.*ref* FROM *name*" (the last FROM, as a reference
  can hold one), "BANK GIRO CREDIT REF *payer*, *ref*" and "DIRECT DEBIT PAYMENT TO *payee* REF *ref*,
  MANDATE NO …".
- Apple Pay and Google Pay: "*merchant* (VIA APPLE PAY), ON *date*".
- Chase: "*merchant* Purchase", "*merchant* Purchase | EUR 24.50 | FX rate …" (one payee whatever
  the rate), "From *name* - *ref*".
- HTML entities an export leaves in ("&amp;") are read as their characters, and a brand whose name
  ends in a number keeps it ("Trading 212").
- What a card adds about the money is left out: Starling's rate for a payment in another currency
  ("($3.75, Rate: 1.2810)") and Capital One's day it was made ("on 01 Sep").

**Pay by name** (`analytics/pay.ts`, `paidAs`; the categoriser's step 4d). The payments paired with a
job's payslips (§17) teach the name the bank gives its pay. Money in under that name is salary when
it is between half the least and twice the most of those payments, and dated from a year before
the first to three months after the last. A job at a company you hold shares in is left out, as its
dividends and transfers come under the same name.

**Refunds onto a card** (the categoriser's step 7, `CARD_REFUND_DAYS`). Money in on a credit card from
a payee the card paid in the 120 days before, that nothing else categorised, is that purchase's
refund. It takes the purchase's category, so the two net off in that category (§14), or "Refunds"
when the purchase had none.

**Re-applying categorisation** (`enrich.ts`). Every row you did not categorise is worked out again:

- a payee from elsewhere (the reader's) is kept when all it would get is a name cut from the
  description;
- one cut by an earlier version of the tidying, or left in the bank's words, is replaced
  (`nextPayee`);
- a general word in the merchant list ("COUNCIL", "TICKET") never overrules the category Claude
  gave a row; a brand it knows does;
- a transfer linked between two of your accounts keeps its category and link, but a payee naming
  another account of yours than the one it is linked with takes that one's name (`linkedPayee`):
  two accounts at one bank, or a fixed rate and the easy access it became under one number. The
  same holds whenever a transfer is linked (an import's commit, a proposal, enrichment).

Its preview lists every payment it would recategorise, by group and payee, each transfer whose
payee it would name for the account it is linked with, and each payment that would only gain a tag from
a rule (`gift-aid` changes what Self Assessment counts as Gift Aid). It counts every payment that would
gain a tag, as applying does, and says how many of them keep their category. Before applying, you can
leave any of them as it is this time (`skip`: neither changed nor linked, and offered again next
time), or give it a category of yours (`decided`: written first, as yours, so re-applying never
changes it again). "Always" adds a rule for a payee, in the category you gave all its payments
there: a description that holds the payee, else the payee as the categoriser sees it, whichever
catches every one of them (`payeeRuleMatch`). A payment you put in a category that isn't a transfer
is never linked as one.

**A rule you make** (`applyRule` in `enrich.ts`) applies at once to the rows it matches, and, when you
change one, to the rows it categorised before; each takes what the categoriser now says of it. Nothing
else changes: re-applying everything is its own step, with its preview.

**People** (`shared/people.ts`; the To categorise page, `analytics/queue.ts`). A payment is with a
person when:

- the bank words it as a payment between two people's accounts (a Faster Payment to or from a name,
  Chase's "From *name* - *ref*", or the other party a source gives on a transfer), in its description
  or another document's; not a card payment, a giro credit or a direct debit. A row with no type that
  says no more than the other party's name (a banking app's list: "Alex Reed"), or names someone you
  saved, counts as such a payment;
- and the name is shaped like a person's: a title, initials ("H J REED", "REED AJ", "REED R&C"), or
  one of about 500 common first names on either side ("WHITLOCK HANNAH"), with no word a business uses
  (Ltd, Pay, Cash, Card, Estates…). A whole name a brand also goes by ("Capital One") is the brand;
  an initial makes it someone ("J Morrison");
- and it is not you (your profile's surname and first initial, or a joint name you are in), nor the
  name or an alias of one of your accounts or banks, nor a transfer linked between your accounts.
  Someone you saved (`people.json`) is a person whatever their name looks like.

One person's names share a **key**, their surname and first initial: "Hannah Reed", "H REED" and "REED
HANNAH" are one, and so are "Zoë Reed" and "ZOE REED". Of two people you saved whose names differ only by
accents, a payment is with the one it spells; if it spells neither, it is not said which, and it is
grouped under its own spelling. A joint name keys on the surname and every first initial ("REED R&C" is
"R & C REED").
Two first names could be either way round ("TAYLOR SAM"); someone you saved is found either way.

What each payment was is **yours to decide**: payments with people stay as they are until you
confirm each one, and those not decided by you, a rule of yours or an agreement are listed. A
suggestion, with its reason, only fills in the choice (`suggestFor`). For money in:

1. a loan ("loan", "lend", "borrow"): no suggestion;
2. words that square something up ("half", "share", "owe", "paying back", "expenses", "refund"):
   paid back, in the category of what was shared when the words say (a share of a present goes in
   gifts);
3. an occasion, pocket money, love or kisses ("xmas", "birthday", "congrats", "xx"; the occasion is
   the reason given): a gift. Who it is from ("FROM NAN") is not: most money from family is a gift,
   not all of it;
4. half, a third, a quarter or all of a payment you made in the 90 days before (`SHARE_DAYS`), to
   the penny (within a penny a part for a split that doesn't divide evenly): paid back, in that
   payment's category, else in what the reference says was shared. Not cash, transfers or other
   people's payments; not under £5; "all" needs £20 or more, not in round pounds. A share in round
   pounds counts only when the reference doesn't say what was shared ("Train home" for £40 is a
   train, not half of an £80 shop);
5. words for your own money ("top up", "savings"): yours moving;
6. what you said the person usually is;
7. what you chose for 3 or more of their earlier payments the same way, if 70% or more were one
   category;
8. what was shared, from the reference's words alone (trains, a holiday, the phone) or a brand in it;
9. the category the reader, the bank or the built-in list gave it;
10. your surname: a gift, marked "check".

Money out goes the same way, a gift or your share of something, without 4 and 10. Only 2–4 come from
the payment itself, and of 4 only a share not in round pounds: those are ticked for you to confirm.
Where each choice goes:

| | Money in | Money out |
|---|---|---|
| A gift | Gifts received | Gifts |
| Paid back / your share | what was shared, else Paid back to you | what was shared, else Other spending |
| Your own money | Between my accounts | Between my accounts |

Money paid back in a spending category counts against spending in it, and Paid back to you
counts against spending as refunds do (§14).

**Cash and cheques paid in** (the categoriser's step 1b; `suggestForCash` in `shared/people.ts`) to a
current or savings account are yours to decide like a payment with a person: nothing on them says
whose money it was. Cash is known by its words ("CASH PAID IN AT", "POST OFFICE CASH DEPOSIT",
"COUNTER CREDIT") or the bank's type for it ("ATM", "Cash"); a cheque by "CHEQUE" or "CHQ" in either.
No category is given them but by a rule of yours: not the merchant list, the bank's category or the
reader's. They are listed first among people on the To categorise page, uncategorised money in until
you decide. A suggestion only fills in the choice, and none is ticked:

1. cash: a cash withdrawal of exactly the amount in the 30 days before (`CASH_BACK_DAYS`), your own
   cash back;
2. what you chose for 3 or more of the same (cash, or cheques) paid in before, if 70% or more were
   one category;
3. paid in from a week before Christmas Day or your birthday (your profile) to a month after
   (`CASH_GIFT_WINDOW`): a gift;
4. cash: withdrawals in the 30 days before adding up to the amount or more, your own cash back;
5. else a gift, marked "check": cash or a cheque paid in is often a gift, not always.

Your own cash back goes in Cash withdrawal, so it nets off the withdrawal it came from (§14), and a
cheque of your own money is a transfer; a gift goes in Gifts received, and paid back in Paid back to
you.

**Rules from your decisions** (`analytics/queue.ts`):

- **When:** a payee you put in one category at least twice one way (`RULE_FROM_DECISIONS`), all in
  that category; or, when you put none of them anywhere, one the reader put in one category three
  times or more (`RULE_FROM_READER`). Only spending and income categories; never a person's payments
  or cash and cheques paid in.
- **Now, or for the next ones:** offered when the rule would categorise a payment now. When you
  decided every payment from the payee yourself, it is offered for the next ones instead ("For the
  next ones"): a category you set is never a rule by itself. Only for a payee that comes back, one you
  decided in two months or more (`RULE_NEXT_MONTHS`), one of them in the last year
  (`RULE_RECENT_DAYS`): a café on one trip, however often, is not. And only when the app would not
  get the next one right by itself: run on your newest decision, without it, its merchant patterns,
  your rules or an agreement would not give that category (pay from a job is salary already).
- **Never** for a payee a rule of yours already answers (an enabled rule catches every payment the
  suggestion comes from, whatever category you gave it: making the rule ends the suggestion, even in
  another category); nor for one the app files elsewhere more often than you put it there (payments
  its merchant patterns, a rule of yours, an agreement or a transfer link categorised otherwise
  outnumber your decisions). Your decisions there are about when or where, not who: three taxis on
  holiday don't make every taxi a holiday. A rule that would move more such payments than you
  decided is too wide too.
- **The rule:** money that way whose description holds the payee (one of 4 letters or more); else
  whose payee, as the categoriser sees it, is the payee. A rule that would catch a payment you put
  in another category is too wide and isn't offered. What it fills leaves out payments a rule of
  yours catches: that rule comes first. When some payments it would catch are under a
  quarter of the smallest you decided or over four times the largest, it keeps to half the
  smallest to twice the largest.
- Two payees that are one (a statement's wording and an app's) offer the rule that fills more,
  once.

**Changing or deleting a rule** re-categorises what it catches and what it categorised before
(`applyRule`): switched off or deleted, its payments go back to what the app makes of them without it.
Yours stay yours. Making a rule shows what it would move first: the payments it catches that are in
another category now, by that category (`POST /rules/preview`).

**How a rule's words match** (`shared/categorise.ts`, `compileRule`): case aside (unless the rule
says), a run of spaces counts as one, in the rule and in what it is matched against. Some cards pad
descriptions to fixed columns ("EXAMPLE - BARBERS         YORK"), so a rule made from the payee's words
("Example - Barbers York") matches them as it matches another card's. A pattern (`regex`) is
matched as written.

**What's left** is the uncategorised payments in the period, not a person's, not cash or a cheque paid
in and not one a suggested rule would fill, grouped by payee and direction, the largest total first.

**Guesses to check** are the payments in the period the app categorised from a guess: the bank's own
category (`categorisedBy: "bank"`) or the reader's suggestion (`"ai"`). They are grouped by payee,
direction and category, the largest total first, with the bank's own words for its category. Not
listed: a person's payments and cash and cheques paid in (decided above), transfers linked between your accounts,
split payments, and payments a suggested rule would fill. They count as categorised until you act;
confirming or changing one makes it yours, and "always" makes a rule for its payee. Your rules,
schedules and the names the merchant list knows are not guesses.

## 11. Allowances (`analytics/allowances.ts`)

**ISA:**

- Subscriptions in the tax year are, per ISA:
  - the latest provider-reported `taxYearContributions` for that tax year, if any, plus what the
    records below show after the day it was seen (it is the year so far, not the year);
  - else positive `contribution` rows (net of withdrawals for flexible ISAs);
  - plus bank payments to it on dates its own statements do not cover (allowing 10 days to
    arrive). For a flexible ISA, subtract same-year withdrawals from the combined total
    before flooring it at zero.
- The LISA counts within the £20,000.
- A separate cash-ISA cap applies only in a year whose UK table sets one (none does: Budget 2026
  dropped the 2027/28 under-65 cap).

**LISA:**

- Contributions against £4,000.
- **LISA bonus** (`lisaBonusByYear`), account by account. HMRC pays it some weeks after each
  payment, so the bonus on a March payment can arrive in April: a bonus counts for the year of the
  payments it is for, not the year it is dated in.
  - Each payment counted above (the LISA's `contribution` rows and payments to it only the paying
    account records) earns 25% of it, to the penny, oldest first, within its year's £4,000.
  - Each `government-bonus` row, oldest first, pays the oldest earned amount dated on or before it,
    and may split across payments (and years). What no payment before it earned counts for the year
    it is dated in.
  - **Bonus earned** (`bonusEarned`) = the year's payments' earned amounts added up, at most £1,000.
    When a provider's "paid in this tax year" (with what came after it) is the year's figure and the
    rows do not add up to it, 25% × min(that figure, £4,000) instead.
  - **Bonus received** (`bonusReceived`) = the bonus rows' parts matched to the year's payments,
    plus those dated in the year that no earlier payment earned.
  - **Bonus still to come** (`bonusStillDue`) = what the year's payments earned that no bonus paid
    (at most the bonus earned); with a provider's figure instead, max(0, earned − received).
  - Notes say which bonuses arrived after the year's 5 April, and which bonuses dated in the year
    were for another year's payments.

**Pension annual allowance** (`pensionTotals`), scheme by scheme, then added up:

- **A pension account from its own rows:** personal contributions, with their relief at source
  (below); plus employer contributions.
- **Relief at source** (`reliefByPayment`) counts in the tax year of the payment it is on. The provider adds
  it weeks later, so a payment in March can have its relief in May.
  - Each payment of yours earns r/(1−r) of it, to the penny. Each `tax-relief` row, oldest first, pays the
    oldest earned amounts dated on or before it, and may split across payments (and years). Up to 2p of
    rounding stays with the payment. What no payment before it earned counts for the year it is dated in.
  - What a payment earned and has not received yet, beyond 2p, is estimated, and a note says so: all of it
    when no relief has reached the payment, else the rest. With none recorded for the year, the gross is
    what you paid ÷ (1−r). £800 on 20 March and £800 on 6 April, with £200.03 in May: 3p of it is on the April
    payment, £199.97 is estimated, and each year is £1,000 gross.
  - £8,000 in June with £2,000 in August, and £16,000 in March with £4,000 in May: £30,000 gross in the
    first year and nothing in the next.
- **A pension statement's figures for the year replace its account's rows**, kind by kind (what
  you paid, the relief, the employer's), as an interest certificate replaces its account's interest.
  The statement's scheme is the account its figures name, else the one pension account the same
  statement updated, else (below) the one it is known to be for, else a scheme of its own. Documents state what you paid and the basic-rate
  relief the provider added separately (`pension_contribution_employee`, `pension_tax_relief`):
  their sum is your gross contribution, and a statement that shows relief is relief at source.
  Salary sacrifice is an employer contribution.
- **A statement that shows relief and names no account** (`placeUnlinked`) is an account's, not a second pension:
  - when it gives what you paid as that account's rows (up to its last day) or own statement do, within 2p,
    unless their providers are known and differ;
  - or when its provider has one relief at source account, and it gives no less than the rows there.
  - £800 with £200 of relief on a SIPP's rows and on such a statement is £1,000. A second copy of a statement
    adds nothing. One that may be money already counted, and is not known to be, stays a scheme of its own in
    the allowance (too much is safer there) and is left out of the relief claimed (§20).
- **Pension documents that name no tax year** (`pensionDocuments`) count in the year their last day is in, as
  Settings → Tax documents lists them, and as a statement that names it does. Left out are:
  - one that repeats another's money, as that page tells it (`pensionCopies`): £4,000 for 2025/26 and a copy with
    only its days are £4,000;
  - one that may be money counted already, or another year's, which is said with its reason, and is to check in the
    relief claimed (§20): it has no span of days; its days are in two tax years; it is for only some of the days
    its account has payments on up to its last day, which it would otherwise replace; or it names no account, or a
    workplace one no job is known to pay into, and may be your payslips' pension or a payment on an account at its
    provider. Tax documents still has these in its total: it adds up what documents say.
  - Only a statement that names the year, or whose own days are all of it, makes the year's contributions known.
    One for a quarter counts, and the days it is not for are still missing.
- **Payroll pensions** (`analytics/payroll-pensions.ts`). Each payslip's pension money is your
  deduction (its pension lines, else the rise in its year to date) and the employer's (printed,
  else the rise in its year to date: §17). A row of a pension account is a payslip's money when it
  is the two together, to the penny, dated from 7 days before the pay date to 62 days after
  (`PAYROLL_ARRIVAL_DAYS`); each payslip takes the first such row, oldest payslip first, each row
  used once. A job pays into the account it names (`pensionAccountId`), else the one naming it
  (`pension.employer`), else the one where two of its payslips' money arrives (or its only one).
  - Its rows that are payslip money count with their payslip: in the payslip's tax year, yours and
    the employer's as the payslip splits them. The rest of its rows count by their own dates.
  - Its job's payslips in the year count on the account (labelled "with its payslips"), even
    before their money arrives.
  - When the two arrive apart, a `contribution` row of your amount and an `employer-contribution` row of
    the employer's, both in that time, are the payslip's money.
  - **Payslips not imported.** With no pension line, a payslip's rise in its year to date also has the money of any
    payslips missing before it, which the account's own rows can give as well. It counts once only when your
    `contribution` rows prove to be that money: those since the payslip before (else since the tax year or the job
    began), up to the pay date, add up to the rise to the penny; or all are of one amount, and one more of it, the
    payslip's own, makes the rise.
  - In any other case both count: too much of the allowance can show as used, not too little. So it is with
    a month missing from the account, a payment of your own among the rows, rows that hold both contributions
    together, and two jobs paying into one account at the time.
  - The proof is by amounts, so it can be wrong in one way: payments of your own that add up to the rise, or are
    each of the payslip's own amount, in an account with no row for the payroll's. They then count as payroll money.
- **A statement's figures to a day before the year ends** (a summary of the year so far) stand for
  the year up to that day; the account's own money after it (rows by date, payslips by pay date)
  is added. A kind the statement does not give is the account's own for the whole year, once: £800 of yours on
  20 March, a statement to 31 March of £100 from the employer, and £200 of relief in May are £1,000 gross.
- **A statement and the payment's year.** A statement's payments, and the relief it shows, take precedence
  over the rows up to its last day (5 April when it gives none). It has only the relief received by then,
  and relief counts in the year of its payment, so for relief at source:
  - Relief received after that day on the statement's payments is added to the statement's year, up to what
    they earn: £800 and no relief to 5 April, then £200 in May, is £1,000 in that year and nothing in the next.
    None is estimated on them before it arrives.
  - Relief the statement shows beyond what its own payments earn, received in its year on an earlier year's
    payments, counts in the earlier year only.
  - Where a statement gives its relief, payments only it shows are matched as if made on its last day. Relief
    only it shows then pays its own year's payments, and after them what earlier ones are owed, before any later
    row does. £800 and £200 of relief to 5 April, then £800 on 1 June and £200 on 1 August, is £1,000 in each year.
  - A later row that no payment is owed is the relief a statement showed already, and counts once: £800 in March,
    £200 of relief to 5 April and a £200 row in May is £1,000 in the first year and nothing in the next.
  - A statement that gives what you paid and no relief adds no payment to match. Its account's rows up to its
    last day say what its total is, to within 2p. It is net when it is their payments, and their relief is
    added: £800 is £1,000 gross. It has relief in it when it is their payments with the relief received by that
    day, or with all the relief on them: £1,000, with £800 on 20 March and £200 in May, is £1,000 gross, not £1,200.
    Relief on those payments that it does not have is added.
    With no payment on the rows by that day, a total of just the relief received is that relief, not a payment:
    £800 on 20 March, £200 of relief in May and a statement of £200 for the next year are £1,000 and nothing.
  - When the rows' payments do not explain that total, it is net if the relief on the rows is what it would earn, else
    a gross total with that relief in it. With no relief on the rows it is taken as it is, and none is estimated.
- **Payslip deductions** are their job's scheme (else their employer's). For a job whose payslips
  were read in full, the year so far is the year to date they print (your contributions and the
  employer's, "Payslips in full" in §17), so contributions the employer makes, which payslips show
  only in that column, count. When they add up to a statement's figure to the penny (your
  contributions, else the employer's), they are that statement's money and count once. A job whose
  pension goes into an account that has its own rows or statement for the year (the job's
  `pensionAccountId`, an account whose `pension.employer` is the job, or the account its payslips'
  money arrives in) is counted there, not again. Otherwise they are a scheme of their own.
- The total is every scheme's: a SIPP's employer contributions and a workplace scheme's both count.

**Pension arrangements** (a job's `pensionArrangements`, `analytics/arrangements.ts`): what an
employer's form set up to pay into a pension account of yours, checked against the account's
`employer-contribution` credits of that amount, to the penny, each used once:

- **A single payment** arrived when such a credit falls within 60 days of the form's date
  (`SINGLE_PAYMENT_DAYS`).
- **A monthly one** is checked from its first collection, looked for within two months of the form
  (`FIRST_COLLECTION_MONTHS`), to the month it ends or now. Each month has a collection or is
  listed as having none; this month's may not have come yet, so it is never listed.
- Employer contributions into the account from the first arrangement on that none accounts for are
  listed apart.
- The contributions count for the annual allowance as above, whatever an arrangement says: the
  arrangement is only what was set up.
- **Not yet known** (`incomplete`, with each account's `missing` days) when a pension account has
  days of the tax year missing (§3, **Missing days**) and no statement figures exist for the year:
  the amount used is then a minimum.
- **Taper** (`pensionTaperIncome`, `pensionAnnualAllowance`), for this year and each earlier one, from
  that year's income (**Tax band**, below: pay, profits, interest and dividends) and pension money:
  - threshold income = income − relief-at-source contributions that have relief (gross) + pay given up by
    salary sacrifice (what payslips show you gave up, on an account marked salary sacrifice);
  - relief at source stops at the higher of £3,600 and earnings: pay after what is taken from it before tax,
    and profits, not rent, pensions received or other income. £12,570 of pay, £230,000 of dividends and
    £60,000 paid in give £242,570 − £12,570 = £230,000. With £40,000 from an employer, adjusted income is
    £282,570 and the allowance £48,715;
  - that limit is the cautious reading of the law, here and in Planning (§23). FA 2004 s228ZA(5)(c) takes off
    contributions you are entitled to relief at source on, and s190 sets the most relief there can be. HMRC's
    manual (PTM057100) takes off what is paid by relief at source and does not mention any over that limit.
    Taking all of it off would give a taper less often;
  - adjusted income = income + contributions taken from pay before tax + pay given up + the employer's
    contributions;
  - the income is already less both: taxable pay on a P60 is, and the salary in Settings is counted less them
    (**Tax band**, below). So from that salary threshold income = salary − contributions taken from pay by net pay −
    relief at source (as above), and adjusted income = salary + the employer's;
  - when threshold income is over the year's limit and adjusted income over its own, the allowance is
    max(minimum, allowance − ⌊(adjusted − limit) ÷ 2⌋): £300,000 of salary alone gives £60,000 −
    £20,000 = £40,000;
  - a statement does not say how much of an employer's contribution is pay given up. When that could
    take threshold income over the limit, a note says so, and no taper is made;
  - **pay known only in part** (basis `minimum`). The most the year's income could be is worked out: pay
    to a date ÷ the share of the year it covers, and take-home pay ÷ (1 − the additional rate − the upper
    NI rate). When that much would bring a taper (or a further one), the allowance is **uncertain**. This
    year says so beside its figure. An earlier year does not say what it left: £170,000 of take-home pay
    could be £320,755 before tax, an allowance of £29,623. The ledger below uses that least allowance, so
    what later years drew is never understated. When it could not, the year counts with a note that its
    income is not all known;
  - **income not settled** (as for "Interest that is tax-free", below) makes the allowance uncertain in the
    same way. Payments that may be taxed add what they come to to the most the income could be. Income with
    no known amount (a Yes with no figure, or a currency with no exchange rate) could always bring a taper,
    so the least allowance is the year's minimum. What an uncertain year drew from earlier ones is given as
    "up to", since it may have drawn nothing.
- **Carry-forward** (`pensionCarryForward`, a pure ledger in pence over the six years before):
  - each year uses its own allowance (tapered) first; what is over draws on the unused allowance of the
    3 years before, the **earliest first**; what is drawn is gone for later years. £40,000 paid in
    2024/25 and £80,000 in 2025/26 leave nothing of 2024/25 to carry forward, not £20,000 (when nothing
    earlier is known to cover it);
  - for any year: unused left + drawn by later years = max(0, allowance − paid in), and drawn from
    earlier years + not covered = max(0, paid in − allowance);
  - a year is **unknown** (not assumed) unless no pension account that existed then has a day of it
    missing, or statement totals exist for it. An unknown year covers nothing, so what a later excess
    would have taken from it falls on the years that are known: what is left is never overstated by
    that. An unknown *later* year may have used some of an earlier one's: a note says so.
  - The six years are the three that can be used and the three those draw on. An excess more than three
    years back is counted from those six alone.
  - A note says what covers this year when it is over its allowance, and what nothing does.
- **After flexible income** (`profile.pensionFlexiblyAccessedOn`, or `flexiblyAccessedOn` passed to `allowances`): from
  the day after it, what is paid in is limited to the money purchase annual allowance, and no earlier
  allowance covers more. In a later year the limit is min(allowance, MPAA). In the year itself it is
  min(allowance, paid in up to that day + MPAA), a statement's yearly total counting as paid after it.
  Taken on 5 April, nothing in that year came after it: the year keeps its own allowance, whatever a yearly
  total says, and the limit starts with the next. A day still to come changes nothing until it is here, and a
  note says when it will. Defined benefit pensions, and the alternative annual allowance for them, are not
  worked out. Until it is set, a note says that the £10,000 applies to anyone who has taken flexible income.

**Interest that is tax-free** (`taxFreeSavings` in `shared/uk.ts`):

- What interest is measured against is the sum of three parts, the same the liability uses (§20), so
  interest up to it is charged nothing there and interest over it is:
  - the personal allowance that pay and profits leave: max(0, PA − other income);
  - the starting rate for savings: max(0, £5,000 − max(0, other income − PA));
  - the Personal Savings Allowance for your band.
- £13,000 of pay and £3,000 of interest: 0 + £4,570 + £1,000 = £5,570, so none of it is taxed.
- The first two count only when the year's other income is known: a year that is over with every
  employer's pay for the whole of it (basis `documents`), or the salary you gave in Settings for one still
  running. Last year's P60 (which may be for part of a year), a P45 or pay so far may yet be added to: the
  Personal Savings Allowance alone counts, and a note says more may be tax-free.
- Other income is every income the band below counts: "income not from savings or dividends", rent and
  pensions among it. £13,000 of pay and £10,000 of rent leave £1,000, so £5,500 of interest has £900 to pay.
- Where there is income not settled here (`otherIncomeOf`, `unknown`), only the Personal Savings
  Allowance counts, and the note says what it is: a Yes on the return to pensions or benefits, other
  income, property, work for yourself, a partnership, a trust or income from abroad with no figure for it;
  payments into your accounts categorised Other income, and benefits other than Child Benefit (a State
  Pension is taxed, others are not), until the return gives the amount taxed or says there was none; and
  income in a currency with no exchange rate, until the return gives it in pounds (a job's pay in SA102 box
  1, other income in TR 3 box 17), says there was none, or, for take-home pay and bonuses, says that the jobs
  listed are all of yours.

**Personal Savings Allowance:**

- Interest on taxable accounts: `interest` rows, and in a general investment account also its
  investment income worded as interest and not as a dividend ("Interest on cash", "Share lending
  interest"): "interest" as a word of its own, not inside a name ("Pinterest Inc"). An account can have both, and each row counts once: £30 marked Interest and £20 of investment
  income worded as interest is £50. Replaced per account by that account's interest-certificate figures, all of them
  together (a platform gives one for its cash and one for lending shares). A figure is an account's
  when it names it, else when its payer is a provider with exactly one general investment account
  of yours (`statementAccountOf`). The provider (`providerOf`) is one you added when the payer is its
  whole name (any case, with or without "Ltd") and you have an account there, else the one in the
  built-in list whose name is in it. So £2,000 of dividends on the rows of your one account at "My
  Broker", beside its statement of £2,000 for the year, is £2,000 whether you added My Broker or not.
  One you added with only ISAs or pensions in it gives way to the one in the list whose name is in the payer,
  when your general investment account is there: no statement for tax is about an ISA or a pension.
  - A statement in a currency with no exchange rate does not replace the account's own rows: they count, and
    the statement is said not to, for you to check (a rate would have it replace them). Beside another
    statement of the account it is an amount of its own: £50 and $3,000 is £50, and $3,000 not counted.
- **Documents that name no tax year** (interest or dividends; `datedDocuments`) are added to a total only when
  they can be nothing else in it. Money that might be counted twice, or in the wrong year, never is:
  - one counts when it is for a span of days, all of them from 6 April to 5 April of the year, and none of
    them is in another document's, or has payments, of an account it may be about. Two documents may be about
    one account unless what both say (the account, the provider, the bank's name) tells them apart. Another
    currency does not: a certificate for $100 may be for £75 of interest that is counted;
  - a copy adds nothing and is not said: the same account, currency and amount, to the same day (a certificate
    that names the year and no days is for all of it); so is one that comes to exactly its account's own
    payments in its days. A dividend voucher is a copy by its company, amount and day;
  - a dividend voucher counts, whatever its days, when a credit that paid it is found (`creditOf`);
  - every other one is in no total and **to check** (`unsure`), said beside its box, on Self Assessment prep
    and on Allowances with the reason: its days are in more than one tax year (said in each); it has only a
    date, which may be the day it was issued; its days are also in another document's (a year so far given
    twice: neither counts); or payments that are counted may be the same money. Your figure in the box settles
    it. In a currency with no exchange rate it is left out as any other is (§20), once: not again for
    something here in that currency that it may repeat.
- **Settings → Tax documents** lists every figure of the year, a dated one by the year its last day is in
  (`figureTaxYear`), but a kind's total has each amount once (`notInTotal`): £120 for 2025/26 and a copy with only
  its days is £120. Interest and dividends leave out what the return does (a copy, and one to check); Child Benefit,
  what another figure replaces. Of any other kind, and on an ISA, a figure that names no year is left out when it
  repeats one of the same payer or account: its amount to the same day, or a statement for days in another's
  (`repeats`). Each says why beside it. One that comes to its account's own payments is in the total.
  The return and its preparation leave the same copies out of benefits in kind, rent, self-employment income and
  Gift Aid (`figuresOnce`): £1,200 of benefits for 2025/26 and a copy with only its days is £1,200 in box 15.
  Figures that name different jobs, or give different PAYE references, are never copies, though the employer's
  name is the same: £1,200 from each of two such jobs is £2,400, £1,200 on each one's page. One that names only its
  job has that job's PAYE reference. A figure for the year that does not say whose it is stands for one job's copies,
  or one account's, and no other's: £1,200 for 2025/26, and £1,200 with only its days from each of two jobs, is £2,400.
  It then goes on that job's page: £1,200 on each. Those that say most of whose they are (a job, a PAYE reference, an
  account, any other reference) are matched first, so the order they were added in changes nothing; beside a known
  job, a reference that is not a PAYE one ("Scheme 7") does not make another, nor hide which job it is: job A's benefit
  under "Scheme 7" and one under job B's PAYE reference are two. A benefit that nothing places at one of two jobs under a
  name, or under a name and a PAYE reference both have, is on neither page, and is asked about.
- **Overlapping figures** (`overlapWarning`). Self Assessment and Tax documents compare rental income,
  self-employment income, benefits in kind and Gift Aid donations separately within the year each total
  uses. A short benefit linked to a job still belongs with benefits in Tax documents. Only non-zero
  figures left in the total after the copy and exchange rate checks take part.
  - Both ends of a stated period count. Two equal dates always mean one day. A start alone runs
    to the end of the named tax year, or to `date` if the figure names no year.
  - An end alone means one day unless it falls in the final six days of the named tax year
    (31 March to 5 April inclusive). For the overlap check, that statement runs from 6 April
    to its printed end. For example, a 2025/26 statement ending on 31 March 2026 covers the
    first quarter and stops before a payment on 1 April 2026.
  - With neither end given, an imported figure naming a tax year covers 6 April to 5 April. Its
    `date` is the document's issue date, which can fall after the year. Gift Aid receipts and annual
    summaries share one kind, so an imported Gift Aid figure dated within the named year **before**
    5 April is treated as one donation. On 5 April or outside the year the named year takes precedence.
    A date entered by hand or a date with no named year means a single day. A year alone covers the year.
  - When matching Gift Aid imports, a receipt's day distinguishes equal gifts to the same
    charity. A repeat of the same receipt is left unticked, and so is an equal one when either day
    is unknown. Each stored gift matches one line: a receipt for two £25 gifts, with one £25 gift
    stored for that day, adds £25. This also applies when comparing pending uploads, dated receipts
    first, and committing one receipt unticks a copy of it still waiting, unless you changed that
    draft or only the waiting one has a day. A statement with a stated period still matches by period, regardless of
    when it was issued.
  - Two single payments on the same day do not trigger a warning. Neither do lines for exactly the same
    days on one import, such as a car and medical cover on one P11D. A payment within a longer period,
    different periods sharing a day on one document, or overlapping statements from different imports
    do. Both views show the file names, labels and dates to check.
  - £12,000 for the year and £3,000 for a quarter still total £15,000. The quarter could be part of
    the year or rent from another property. The warning changes no box or calculation.
- The allowance is for your tax band, which is worked out, not set (below).
- A minimum while a ledger account outside ISAs (not a debt) without an interest certificate for
  the year has days of it missing (§3, **Missing days**). The ISA and LISA figures follow the same
  rule for the days a provider's "paid in this tax year" does not stand for.

**Tax band** (`taxBandEstimate`, with the pure `taxBandFor` in `shared/uk.ts`):

- Income for the year, in whole pounds:
  - pay, job by job, from **one source per employer and year** (below), never two. A figure is a
    payslip's when its document was a payslip, else when its period is under 200 days;
    - salary and bonuses received (categories `salary` and `bonus`, after tax) from employers no figure
      names count as a floor; figures naming no employer are taken to cover all of it. Salary the Pay tab
      pairs with a payslip, or lists under an employer with payslips (§17), is that employer's
      and never counts again;
    - for the year in progress, a larger full-year estimate wins: your salary in Settings, less what went into
      your pension from it before tax, else last year's figures for the whole year;
    - that salary is before pension contributions, and a document's taxable pay is after them. So what your records
      have for the year paid by net pay, and given up by salary sacrifice, comes off it (`takenFromPay`, as the taper and
      Planning have it), to no less than £0. £52,000 with £5,200 paid in is £46,800: basic band, a £1,000 savings
      allowance, and £3,470 of the basic rate band left for gains. Not taken off:
      - relief at source, which is paid from taxed pay and widens the bands instead (E, below);
      - contributions the records do not have yet. None is carried on to the year's end, so early in the year the band
        may read higher than it will be;
      - pay given up that a statement shows as the employer's money: how much of it is yours is not known, so
        nothing is guessed, and a note says that the band may be lower;
    - pay whose documents are in a currency with no exchange rate counts as you gave it in pounds on the
      return (SA102 box 1), when you have;
  - benefits in kind (`benefit_in_kind`);
  - side income: turnover (`side-income` rows and `self_employment_income` figures) less the
    trading allowance, when over it;
  - rent (`rental_income` figures), in full when over the property allowance, since a document may give the
    profit already; other income (box 17 less box 18 on your return, else `other_income` figures); and the
    pensions and taxable benefits on your return (TR 3 boxes 8, 11, 13, 15 and 16), while the return says
    you had them;
  - interest and dividends: the amounts counted for the allowances above. Where some have no exchange rate or
    are on a document to check, what your return's boxes come to, once each such box has your figure
    (`investmentIncome`): interest, box 1 ÷ 80% + box 2 + box 3; dividends, boxes 4 and 5 and each country's.
    Until then the band may be higher, and what is missing makes a pension allowance uncertain as other
    income not settled does: at most what the document comes to, or with no rate any amount.
  - a benefit, rent, self-employment or Gift Aid figure that repeats another and names no tax year is left out here
    and on Planning, as on the return (`figuresOnce`): £4,000 of rent for 2025/26 and a copy with only its days is
    £4,000.
- Band extension E = gross relief-at-source pension contributions (your part, relief included) +
  Gift Aid paid ÷ (1 − basic rate).
- Adjusted net income = total − E. Personal allowance = max(0, PA − ⌊max(0, ANI − £100,000) ÷ 2⌋).
- Taxable = max(0, total − allowance). The band is the highest one taxable income reaches:
  - none at 0;
  - basic up to the basic-rate limit + E;
  - higher up to the additional-rate threshold + E;
  - additional above.
- These are the UK bands that savings and dividends use everywhere. A Scottish taxpayer's pay is taxed
  at Scottish rates (§20), which this band does not show, and the page says so.
- **Basis:**
  - `documents`: every employer's pay is a figure for the whole year (a P60, HMRC's figure for a
    finished year, or yours), and no salary is unaccounted for;
  - `estimate`: pay comes from your salary or last year's figures;
  - `minimum`: pay is known only so far (payslips, a page to a date, or salary after tax), so the
    band may be higher.
  The pages label the band with its basis.

**One source per employer and year** (`analytics/sources.ts`). A job's pay, tax, NI and student
loan for a year can be stated by its P60, its P45, HMRC's taxable-income pages and records, and the
payslips. Each kind of figure counts from exactly one of them; the others are kept and shown beside
it.

- **One employer:** the figures and HMRC records of one job (`employmentId`, `employments.json`)
  are one employer's. Figures with no job are one employer's when their names match once reduced
  (`payerKey`), or they carry the same PAYE reference ("123 AB456" = "123AB456" = "123/AB456"), transitively.
  A payslip read in full with no job goes with its own figures, else with the job it names (as an
  import would match it), else it is its employer's by name.
  Figures and HMRC records under no job (a P60 typed in Settings, say) are a job's when they name it (its
  name, another it goes by, or its PAYE reference) and it has figures of its own in the year: £30,000 typed
  beside a £2,500 payslip is one page of £30,000. They stay apart when two jobs share the name, or the PAYE
  references differ.
  Benefits in kind (`benefit_in_kind`, box 15) go by the same names and PAYE references: on the page of the pay
  they share one with, else of the one job they name, with pay in the year, and never on two. £1,000 typed under
  another name the job goes by is on the job's page with its £30,000. Those that fit no page, or could be on two,
  are to enter yourself: the return asks about each (`q:benefit-placed:<figure>`), and is not ready until you say
  it is dealt with. What you enter for another job or another benefit does not settle it.
- **Your answers go with the job** (`jobEntries`). Those on the Employment page its figures had under a name
  or reference count on the job's page, unless another job could have had that page. Where both pages have an
  answer and they differ, the later counts, but never a nil over an answer that is something, and the box is
  to check until you give one. A nil for pay or tax on either does not hide the year's figure that came under no
  job (your typed P60's): the figure counts, and the box is to check until you clear the nil.
- **Candidate sources**, for each kind:
  - the payslips added up (as at the last one's date);
  - each other document's figures added up (as at the last date they cover: a year's end, a
    leaving date, a pay date);
  - your own figures typed in Settings;
  - HMRC's record of the job's payments (`payment` records) added up, as at the last pay date: its
    taxable pay for pay, its tax and NI for those. It states no student loan;
  - the payroll's own count: the year-to-date column on the job's latest payslip read in full (its
    taxable pay for pay, else its gross; its tax, NI and student loan), plus the figures of any
    payslips paid after it that do not print one (or were not read in full), as at the last of their
    dates: a student loan of £45 to January and £9 on February's payslip is £54. To a year to date of taxable
    pay, a later payslip adds its taxable pay when it prints it, else its gross.
- **A job that has ended** (on your date, else HMRC's: an employment page's end date, or the
  account's "ended" event) has nothing more to come that year. A source as at or after the day it
  ended is final: the year's figure for it, and Self Assessment says so.
- **The one that counts:**
  1. yours;
  2. a document for the whole tax year (its figures reach the year's end), a P60 first;
  3. else the most recent, as at its date. On the same date a document (or HMRC's record, or a
     payslip's year to date), which states the total, wins over the payslips added up, and an
     imported document over HMRC's record. So the precedence is: yours, a P60, a P45 or other
     document for the whole year, then the latest of HMRC's record, a document to a date and the
     payslips' year to date, then the payslips added up.
- So a P45 and an HMRC page to a later date state one job's year so far once, and a page to a date
  never stops later payslips counting.

**Self Assessment, a page per job** (`selfAssessment`). Each job with pay in the year has its SA102
page: its pay, tax and student loan from the one source that counts for each (above), its PAYE
reference, and the days it started or ended when they fall in the year (yours, else HMRC's). It is
the year's figure when that source is final. The totals above are the sum of these pages.

A Postgraduate Loan's repayments, which a P60 gives in a box of their own, are kept apart from a student
loan's all the way to the return (SL2 and SL3). A payslip's year to date is one figure for both: when the
payslips take a Postgraduate Loan too, the student loan is to check until the P60. A job that only a
payslip in full shows is a job like the others. A P60 that prints nil for a Postgraduate Loan does not
make one due, and the return has you check either box while a job's figure is not the whole year's. Where payslips paid later are counted on top of a year to
date, the payslip shows its own amount and day, and each later one its own.

**Child Benefit received** (`analytics/child-benefit.ts`; Self Assessment prep, and box CB1 of the
return) is what documents say of the days they cover, plus the payments in your accounts on every
other day of the year, so no day counts twice and none is left out.

- A figure covers its period within the year; the year up to its last day when it gives only that; and
  the whole year when it gives no days.
- Of figures for the same days, one counts: yours, else the latest by its date, then one that says it is
  revised, amended or corrected, then the last recorded. A document's own figures for the same days add up
  (one for each child), but a total beside them does not add to them. Currency wording in the label does
  not name a child, and nor does a day or a printed amount: one with a £, a thousands comma or pence, or
  a whole number of three or more digits beside a currency. A shorter whole number with no £ is the
  child's: “Child No 1 GBP” and “2 GBP” are for children 1 and 2.
- A total is a figure that names no child and says it is a total (or overall, both or all), or that comes
  to what the children's figures on its document do, or that revises either; or a revised one for no child
  with no such figure before it. It counts in place of its own document's other figures for the same days.
  When the document gives a child's figure after it, the children's figures count in place of the total:
  one with a later date, else one that says it is revised when the total does not, and of two revised, the
  later in turn. One child's figure alone does so only when the total was for that child alone, since
  otherwise another child's is in the total and nowhere else.
- Two documents' figures are compared one with one, by what each says of itself. A revised figure comes
  before another of the same day; the figures beside it on its document do not, for being beside it.
- Each figure goes by its own date, not its document's first, so an older figure on another document never
  replaces it. With no date, it goes by the earliest its document gives for any days, else the day it was
  recorded; and a revised one, dated or not, by no earlier than the figure it revises. A document replaces all of another's only when all
  of its figures are later.
- A figure that names no child may be for all of them, so it is not added to another document's.
  The latest such figure counts, with only the others on its own document that nothing replaces (and none
  of them when it is a total), unless it
  is itself replaced: all of another document's figures are later, or each child's latest on the other
  documents is. A total that is replaced counts for nothing: it replaces no child's figure, older or newer,
  and nor does any total before it. The children's figures then go by the rules above. A document that
  gives a total goes by the last of them here, whatever else it gives for no child, before or after it.
- A figure that says it is revised, amended or corrected replaces only the one it revises: on its own
  document, the figure for the same days whose label names the same child, or no child as it does. Another
  child's figure still counts. Where several match, it replaces the one, or all of them together, nearest
  its amount; and a revised total replaces every figure that names no child. A document's revisions are taken in turn (by date
  when each has one, else as it lists them), and each replaces an earlier revision as it would the first
  figure, so the last one counts. A date in a label, with a year or without, does not name a
  child; a month alone may. A later document that only
  revises a named child's figure leaves the other children's as the document before it gave them.
- A figure for days that another covers and more is not counted: June's is in the year's.
- Two that cover only some of the same days both count, and it says to check them.
- *Example:* £100 paid in June and £100 in July, with a document giving £100 for June, is £200. The same
  document for the whole year would make it £100. £1,300 for the year, revised to £1,320, is £1,320.
  £900 for a first child, revised to £920, and £400 for a second, not revised, is £1,320 too. Were the
  first child's then corrected to £950, it would be £1,350. January's £900 and £400, corrected in July
  to £970 for the first child, are £1,370 whatever another document of June says of the first child.
  One document's £900 for a first child in January and £410 for a second, revised in July, with another's
  £950 for the first, revised that same day in January, are £1,360, whichever was recorded last.
  One document's £900 for a first child in January and £410 for a second, revised in July, with another's
  total of £1,300 in June, are £1,300. With a third's £950 for the first child, revised in July, the total
  is replaced, and they are £1,360.
  One document's total of £1,300 in January, with £100 paid in August, and another's total of £1,350 in
  June are £1,350.
  One document's £900 and £400 for two children, with their total of £1,300, are £1,300. Were the total
  revised to £1,320, it would be £1,320; and were the first child's then corrected to £950, £1,350.

**Self Assessment alerts** (`selfAssessmentAlerts`, the Overview's alerts). For each of the two
tax years before this one, from the year's position and what you told the app on Tax → Self
Assessment prep (`profile.selfAssessment`: whether you send a return every year, and the year's
status: nothing to do, HMRC told with the tax through your tax code, registered, return sent, or
sent and paid):

- A deadline is **done** when nothing is left to do for the year (nothing to do, HMRC told, sent and
  settled); telling HMRC (the `register` deadline) also once you send returns every year or set any
  status; sending the return once it is sent. The July payment on account is the next year's, worked
  out from the return, so only a year with no return (nothing to do, HMRC told) has it done; it is
  never alerted, since the app cannot tell whether you make payments on account.
- **Tell HMRC.** The app flags income that needs reporting by the year's notice date
  (`requiresNotice`). This includes dividends over the dividend allowance, side income over the
  trading allowance, the year's rent
  (`rental_income` figures together) over the property allowance, or savings interest over £10,000
  before allowances. Interest still to check counts towards that £10,000 here, at what it comes to in
  pounds, and the alert says so. Interest up to £10,000, even above the savings allowance, usually goes through
  your tax code or a tax calculation and gives no registration alert. Nor does
  higher-rate relief, which you can claim for four years, or Child Benefit, whose charge depends on
  a partner's income the app does not know. For a reason that needs notice, the alert starts 60 days
  before 5 October, becomes a warning 14 days before and stays until the deadline is marked done.
- Otherwise, **send the return and pay** (once sent: **pay**) by 31 January, when you send returns
  or the year is registered or sent: from 60 days before, a warning from 14 days before, and after
  it, worded as past, until you say. Sending returns every year raises nothing for a year with
  nothing in your data (no pay, no reason to file) unless you set that year's status.
- One alert a year at most, opening the Self Assessment page at that year, which carries the
  disclaimer.

**HMRC's working out of a year** (a `settlement` record, the latest for the year): the outcome,
the amount and when it was worked out, what is outstanding, and each payment the page lists. A
payment is matched to the money out of your bank that made it: the same amount to the penny, within
7 days of the day the page gives, worded as a payment to HMRC; the nearest such. A refund HMRC owed
you is matched to a credit of that amount from HMRC, on or after the day it was worked out and
within 120 days of it.

**Dividends** (`dividendsOf`): dividends outside ISAs and pensions against the dividend allowance,
**each counted once**. A dividend voucher and the bank credit that paid it are one dividend: a
`dividends` credit (or, in a general investment account, investment income worded as a dividend:
`DIVIDEND_WORDING`, "dividend", "distribution", or interactive investor's "Div 250 …") is a
voucher's when it is the same amount to the penny, within 10 days of the payment date
(`DIVIDEND_MATCH_DAYS`), and names the company (`creditOf`). When the voucher is in another currency than
the account, both are compared in pounds, and the nearest within 25% is it (`DIVIDEND_CURRENCY_TOLERANCE`:
the bank's rate that day is not the one here, and tax may be taken off abroad); the dividend is the
voucher's amount at its day's rate (§2), or what was paid in when there is none. A dividend figure for a span of days (a platform's
annual tax pack) whose account is known (as for interest, below) stands instead for every dividend
credit of that account in its span. One that gives a tax year and no days is for all of that year, when its
payer is the account's provider or it names none: £2,000 for 2025/26 beside £2,000 on the rows is £2,000.
What such a document is goes by its title (`titledAs`):
- a statement, when every word is one a statement is titled in (`STATEMENT_WORDS`: "Total dividends for the tax
  year ended 5 April 2026", "Dividends (box 4)"), a date, or in the provider's or the account's name; or when it
  is a consolidated tax certificate, or a tax certificate or pack with one of those names on it ("AJ Bell Youinvest
  tax certificate"), that names no company but the provider;
- one share's voucher, when its payer or an ISIN names a company, or its title has a company's, a fund's or a trust's own
  word (`SECURITY`: "plc", "ETF", "Trust", "Holdings"): £300 titled "Example Widgets plc dividend" is £2,300;
- with any other word ("Tesco dividend", an unknown brand), a voucher, unless it comes to what the account's
  payments do within 1% (`SAME_DIVIDENDS`): then it is taken as a statement of them, and is to check.

Vouchers with no day that come together to 75% or more of the account's payments are counted beside them, and
are to check. One below £0 is an adjustment. When such statements of an account come
together to under 75% of its payments (`UNDATED_STATEMENT_SHARE`; your share, for a joint account), the
payments count, and each is to check. Between that and all of them the statements count, and what they are
short by is to check. Credits no voucher accounts for count as they are, and so does a voucher whose payment
is not in your data, when it names the tax year ("Documents that name no tax year", above, has the others).

Dividends are taxed before the foreign tax taken off them, and a platform pays them in after it. So where its payments
are split by country for the return (§20, "Foreign dividends on a platform"), that tax is added to the account's line,
which says so (`dividendsBeforeTax`): £850 paid in with £150 taken off is £1,000 against the allowance and in the band.
A statement or a voucher counts as it says.

## 12. Paid in, growth and money-weighted return (`analytics/investments.ts`)

**Paid in** (per account), the first that applies:

- a provider's summary of what was paid in since the start (your and your employer's contributions
  to date, figures with no tax year: [DATA_FORMAT.md](DATA_FORMAT.md)) as new as the latest
  valuation or newer, the newest;
- the total paid in on the latest valuation, when it states one;
  - approximate figures count only when you entered a total with them;
- Σ external flows (contributions, employer, relief, bonus, withdrawals, transfers), only when they
  go back to the start;
  - every valuation before the first flow is nothing, and there is one;
  - or the first flow comes within 31 days of `openedOn`;
  - or a total paid in that a document states (a valuation's or a provider's summary) is what the
    flows up to its day add up to, to the penny;
- otherwise not known: a few months of statements are not everything paid in.

A live feed's paid in (§9, "Live readings"; `feeds/cash.ts`) is the provider's list of cash
movements: Σ deposits + withdrawals + transfers, signed as the provider gives them (money in
positive), in the account's currency; interest, fees and other kinds are not paid in. A movement
your imports file under a category that is not an external flow (a promotion's deposit filed as
investment income) is left out: the import's row carries the provider's reference as its `ID`. It
is recorded on each valuation the feed records (the "total paid in on the latest valuation"
above), and a reading standing for today uses its own. Until the list has been read in full there
is none.

**Growth** = value − (paid in + a LISA bonus the provider reports separately), only with both
known. It is marked when the value is an estimate. That bonus (`bonusAdded`, for an account and in the
totals) is shown beside what was paid in, so paid in + bonus + growth = value.

**In another currency:** the value is in pounds at today's rate (§2), and each payment in at the rate for its
own day, so growth holds what exchange rates made. A stated total paid in that the payments recorded do not
make up counts the rest at the rate for the account's first data. The history is the same, each point at its
day's rates.

- With the one rate in Settings this is the account's own figures at that rate: $800 paid in and $1,000 now at
  0.75 is £600, £750 and £150 of growth. Growth as a share and the return are the account's own, 25%: a fixed
  rate changes no percentage.
- With published rates, growth as a share is growth ÷ (paid in), and the return is worked out on the flows in
  pounds, so both hold what the rates did.
- With no rate nothing is given in pounds.

**Growth and exchange rates** (`attribution`, `analytics/attribution.ts`). An account in another currency
splits its gain in pounds between the investment and the rates. V₀ and V₁ are the values at the start and now,
r₀ and r₁ the rates on those days, Fᵢ each payment in (out negative) and rᵢ the rate for its day:

- total = V₁r₁ − V₀r₀ − Σ Fᵢrᵢ
- underlying = (V₁ − V₀ − Σ Fᵢ) × r₀: its own gain, as if the rate had never moved
- currency = V₁(r₁ − r₀) − Σ Fᵢ(rᵢ − r₀): what is held now at the new rate, less what later payments bought at
  a rate that had already moved

They add up exactly. Underlying is rounded to the penny and currency is the total less it, so they add up to
the penny too: $1,000 at 0.8 grown to $1,200 at 0.75 is £100, £160 of its own less £60 the dollar took.

- With paid in known, V₀ is 0 at the first payment (or first data) and every payment is a flow, so the total is
  the growth shown. Otherwise V₀ is the first valuation, and the total is the gain since.
- `rateSource` is `dated` when every rate used was published for its day, else `fallback`. At the one rate in
  Settings currency is 0: what rates did is not known, not nothing.
- An account in pounds that holds shares priced in dollars has none: its provider's own figure for a holding is
  kept as `fxImpact` when it gives one.

**Totals:**

- Paid in and growth are summed over the accounts where both are known, with the rest counted as
  not known.
- An unknown paid in never turns an account's value into growth.

**Money-weighted return (XIRR):**

- Flows: the first real valuation as money put in, later external flows, and the end value as
  money out.
  - The end value is a live reading's today, else the last real valuation on its own day. £10,000 valued at
    £11,000 a year later made 10% a year, and still does a year after that with no newer valuation: the time
    since says nothing of what it made, and money moved since is left out.
  - An account that moves with its rows (a cash Lifetime ISA) ends on the last day it has data for.
  - Both ends are what the account was worth that day (§9), with its cash when the valuation is of its
    investments alone.
  - With one valuation and no live reading there is no return.
  - The day it ends on is given with it (`xirrTo`), and the page says it when that is before today.
- Solve Σ F_i / (1+r)^(t_i) = 0 with t in years (days/365.25).
- Newton's method, with bisection on [−0.99, 5] as a fallback.
- Undefined for spans under a month.

## 13. Reconciliation and review checks (`shared/reconcile.ts`, `shared/review.ts`)

- **Opening and closing balance:** opening + Σ settled rows = closing.
  A CSV balance labelled in another currency is excluded even if only one currency has transactions.
  - **Card balances printed as amounts owed:** when only subtracting settled amounts reconciles
    the printed balances, negate the opening, running and closing balances together. Payments
    stay positive and purchases negative. A payment clearing the debt leaves zero. When adding
    alone reconciles them, keep the signs, including any credit after an overpayment.
  - **An opening balance printed at the end of the first day** (`openingBeforeFirstDay`): some
    banks print "Balance on 01 October" after that day's rows. When the printed opening does not
    add up, opening − Σ the first day's settled rows does, and the running balance at the end of
    that day (its first or last row) equals the printed opening, the draft opens on
    opening − Σ first day, with a note. Otherwise it stays as printed and the check warns.
- **Running balances:** each row's running balance = the previous row's running balance + its
  amount, in whichever order the rows fit. Statements list rows oldest first and apps newest
  first; the order with fewer breaks is used. Between two printed balances, include every
  intervening settled amount even when its row has no printed balance.
- With no settled rows, the movement and both transaction totals are zero. Check these against
  the printed figures too, as an extraction can miss every row.
- Pending rows are excluded: statement and export balances are of settled transactions.
- Income a fund keeps (an accumulation distribution, equalisation on accumulation units) is
  excluded too: it buys more of the fund and never reaches the cash a running balance follows.
- **An investment account's activity list** (`cashLedger`): the running balances and opening
  balance are the uninvested cash, so the closing balance checked is the closing cash. No value is
  recorded from it.

**Review checks** run on each account in a draft, on the review page and for "Commit all ready".
A warning holds an import back from bulk commit:

| Check | Warns when |
|---|---|
| Account number | the last four digits read are not in the PDF's own text ([INGESTION.md](INGESTION.md), "Account numbers") |
| Not in the text | a balance, contribution figure or balance date read from a PDF whose own text does not print it (`notInText`) |
| Balances | the reconciliation above fails (the rows breaking a running balance are marked) |
| Totals | Σ settled money in or money out ≠ the totals printed on the statement, to the penny |
| Period | a row is dated outside the statement's printed period (not for exports, whose period is their first and last rows) |
| Future | a row is dated after the upload day |
| Balance date | a settled row is dated after the balance recorded with it (no statement period); on a screenshot, after the day it was taken |
| Card signs | on a credit card, a payment to the card (its usual wordings, or just "Payment") is money out, or, with ≥ 3 settled rows, most are money in. Fewer rows with no payment to the card can't tell. The same rule picks the signs of a CSV layout that names no bank, for a card: [INGESTION.md](INGESTION.md) |
| Another account | a payment with the same balance after it, or the opening balance (neither whole pounds), is recorded in another account of yours, and the one it goes to has less of it ([INGESTION.md](INGESTION.md), "Uploaded to the wrong account") |
| Debt in credit | the balance to record on a card, loan, mortgage or other debt is above £0, which says the lender owes you, until you say on the review page that it does (`inCredit`; then information) |
| Unsure | the reader marked a row as uncertain (not a cancelled row, nor a reinvested one left unticked, nor one only printed as made after it was posted) |
| Made after posted (information) | the reader was unsure of a row only because it is printed as made 1–7 days (`MADE_AFTER_POSTED_DAYS`) after the day it was posted (`isMadeAfterPosted`): the row shows that made-on date, and the reader's words say nothing else (no `;`, nothing hidden, unclear or about another field). Recorded as printed |
| Holdings | the holdings and cash come to more than the value shown, or less when the list is not marked as part of the account's holdings; ±max(£1, 0.1%) |
| Holdings, part of the list (information) | a screen lists only some holdings, or one fund's own page: they join that day's other holdings |
| Cash (information) | the balances are an investment account's cash, not its value |
| Repeated (information) | two rows share a date, amount and description |
| Pending (information) | pending rows are left out unless ticked |
| Reinvested (information) | rows of income a fund keeps are left out unless ticked |

Warnings from reading the document (rows dropped as unreadable) also hold an import back.

## 14. Income and spending

Only your own accounts' transactions count: a company's account's rows (`Account.companyId`) are
never income, spending or a transfer of yours. A transfer is linked only between two accounts on
one side of the line between your money and a company's (yours with yours, or one company's with
its own: INGESTION.md, "Company accounts"), so money between you and a company is never left out as
a transfer either: a payment of yours to the company stays in your figures as what it is, until you
mark it as paid for the company or a loan (below), which moves your director's loan instead (§9).

A transaction counts as follows (`classifyFlow`):

- **Excluded:**
  - it is on a market account;
  - or it is linked as a transfer;
  - or it is marked as money with a company of yours, paid for it or a loan (`company.as` ∈
    {`paid-for`, `loan`}), with a mark that counts (shared/company.ts, `movesDirectorLoan`, below),
    whatever its category: it moves
    your director's loan (§9) instead. Pay and dividends marked as such count as their category says;
  - or its category is a transfer or investment kind, except a platform's fee
    (`investment-fee`) paid from a bank account: ii's monthly membership by direct debit is spent.
    Inside the investment account a fee only lowers the value, so it is left out there.
- **Income:** an income category, except one that offsets spending.
- **Spending:**
  - an expense category: money in under one (your share of something paid back, a card's refund in
    the purchase's category) counts as negative spending in it;
  - or an income category that offsets spending (`offsetsSpending`: Refunds, and Paid back to you),
    which counts as negative spending.
- **Uncategorised:** by sign.
- **A split payment** counts as its lines, each in its own category and with its own amount
  (`categoryLines`). What the lines do not add up to stays in the transaction's own category. A
  transfer is never split, nor a row paid for your company or lent to it.

**Money with your company** (`Transaction.company`). A mark counts only while it fits its row
(`markCounts`, shared/company.ts, the one test the store, cashflow, the tax pages, pay, the queue and
the director's loan all use): the company is in your data; the row is on an account of yours that
moves with its rows (not a company's, not valued at market, not a director's loan); not linked as a
transfer; not £0; pay and dividends money in; paid-for and loan rows in pounds and not split. Every
write checks it, and an account cannot change type, valuation or side while that would break a mark
on its rows; a mark broken anyway (a hand edit, a company taken away) counts for nothing, so its row
is an ordinary row of yours in every figure, and Data health lists it. A paid-for or loan row whose
mark counts is left out not only of
income and spending but of every figure built on a category: pay (`analytics/pay.ts`), dividends
(allowances, the company's dividends), side income and gifts to charity (Self Assessment and its
return), payments with people, cash and cheques paid in, the To categorise queue and the categories
the local model is asked to suggest; it is never a transfer between your accounts, so nothing pairs
it as one. Its own account's balance keeps it (§9).

**Spent this month** (the Overview, `monthToDate`):

- Σ spending from the 1st to today.
- Unknown (not £0) until some day of the month has data for every account (§3, joint coverage).
- The change is like for like: day *n* of this month against day *n* of last month, while last
  month has one.
  - Only pairs where both days have data for every account count.
  - It needs pairs for at least half the days so far (`SIGNAL_RULES.minCoverage`); otherwise a
    note says what is missing.

## 15. Budgets (`analytics/budgets.ts`)

A budget is a monthly amount you set (`data/budgets.json`). It can cover all spending, a group
(every category in it) or one category. Spending is §14's: refunds count against their own category,
**Refunds**, not against the budget of what was refunded.

For a budget *B* and a month:

- **Spent** *S* = Σ spending in the month so far, from all the data there is.
- **Data to** *d*: the last day, counting from the 1st, with data for every account (§3). Spending
  after *d* may be incomplete, and the page says so.
- **Usual share by day *d*** *u*: over the past complete months (§3) in the 12 before, the share
  of each month's spending in *B* that was spent by day *d* (the month's own last day if it is
  shorter), averaged over the months with some spending there.
  - It needs 2 such months (`BUDGET_RULES.paceMonths`).
  - Without them, *u* = *d* ÷ days in the month.
  - It is 1 for a month that is over.
- **Heading for** *P* = *S*<sub>≤d</sub> ÷ *u*, where *S*<sub>≤d</sub> is spending up to day
  *d*. It is judged only once *u* ≥ 25% (`paceFrom`); earlier, one bill decides it.
- **Status**, first that applies:
  1. **over**: *S* > *B*;
  2. **on pace to go over**: *P* > *B* × 1.1 (`paceMargin`);
  3. **nearly spent**: *S* ≥ 90% of *B* (`near`);
  4. **fine**.
- **Suggestion:** the median of the spending in *B* over the last 6 complete months (zeros
  included), rounded up. It rounds to £5 steps under £100, £10 under £1,000, and £50 above.
  Groups and all spending with no budget get one too.

The Overview warns about each budget over, or on pace to go over, this month. These are computed
signals, not insights.

## 16. Goals (`analytics/goals.ts`)

A goal is a target funded by accounts you choose (`data/goals.json`). There are three kinds:

- **savings**: an amount;
- **emergency fund**: *k* months of spending, target = *k* × the monthly spending of the recent
  baseline (§3), so it follows your spending;
- **home deposit**: an amount for a first home.

**What the accounts count for:** each account's value today (§9) × its share *s*:

- *s* = 1, except for a Lifetime ISA;
- a LISA counts in full only for a home deposit. The home must be within the LISA price cap
  (£450,000, `uk.ts`), and the LISA at least 12 months old by the target date (from its opening, or
  its first data). The same holds from age 60. A first home over the cap (the LISA a year old)
  counts at *s* = 1 − the over-cap charge on the target date (0.80 from 29 October 2026, 0.75
  before). Otherwise *s* = 1 − the withdrawal charge (0.75).

**Money coming in** *C* each month:

- a wrapper's personal and outside money from the baseline (§3; the LISA bonus included);
- a cash account's net movement in and out over the baseline's period, leaving out income rows
  (interest, prizes), which its rate stands for;
- counted at the same share *s*;
- **into a Lifetime ISA**, what is paid in earns the 25% bonus and is carried on only while the month's tax
  year has room: its £4,000 (`uk.ts`), less what this tax year has had (§11), and nothing from your 50th
  birthday. What is paid in is your payments, or *C* ÷ 1.25 when that is more. A goal's Lifetime ISAs share the
  room. The goal says when the pace does not fit by its date, or in the 40 years followed when that is sooner.

**The path:** each account runs through the moment recursion (§6) with its own parameters (§4)
and its *C*, for up to 40 years.

- Market and pension accounts: expected return, volatility and charges. A flat yearly fee, in your share
  of a joint account, comes off at the end of each month and never takes the account below nothing (§4).
- Cash: its interest rate, with no spread.
- The means add up. The standard deviations add up too, as if the accounts moved together; this
  errs wide.
- The p10, p50 and p90 at each month come from a lognormal fit (§6).
- Amounts are in pounds of the day, not deflated. A target is the owner's amount when they reach it.

**Reached:** the first month in which p50 ≥ target (the median date). The p90 path gives the
earliest likely month, and the p10 path the latest.

**Status:**

1. **reached**: value counted ≥ target;
2. **on track**: the median date is on or before the target date;
3. **behind**: it is after, or beyond the horizon;
4. with no target date, just the dates.

**More a month:** to reach the target by its date, *T* whole months away (none given when there is not one left), at the median:
*X* is the fewest whole pounds a month which, added to *C*, make p50<sub>T</sub> ≥ target on the path above.

- It is found by trying amounts (doubling, then halving the gap), as a flat fee takes only what an account
  has. So growth, every charge and the share *s* are in it: an empty account at £240 a year needs £30 a
  month to reach £2,400 in 240 months with no growth, £20 of it for the fee.
- *X* is split between the goal's open accounts by value. An empty one counts as what goes into it a month,
  or £1.
- A Lifetime ISA's part of *X* has the same limit, after the recent pace, and the same bonus. What it has no
  room for goes to the goal's other accounts, by value. With none, an *X* that does not fit every month cannot
  be paid, so no amount is given and the goal says why. £200 a month for ten months puts £2,500 in an empty
  one; £900 a month is too much for a tax year with more than four of the months in it. *X* is whole pounds here
  too: £333 a month is the most a full tax year takes, as £334 makes £4,008.

## 17. Pay (`analytics/pay.ts`)

The Tax year page's **Pay** tab covers each employer in the year. A figure counts as a payslip's
when its document was a payslip, or, failing that, when its period is under 200 days. Earned pay
from a timesheet is never a payslip's figure: it is shown under the payroll that pays it ("Earned
pay", below).

- **A pay period** is one job's payslip figures with one period (`employmentId`). Figures with no
  job are an employer's when the names match once reduced (`payerKey`: case, spaces and "Ltd" go).
  - Its **gross**, **tax**, **NI**, **pension** and **student loan** are the figures of those
    kinds. A printed £0 is a figure.
  - **After these** = gross − tax − NI − pension − student loan (the deductions read).
  - **HMRC's record of it**: the one `payment` record of the job in the year whose tax is the
    payslip's and whose taxable pay is its gross, or its gross less pension (taken before tax), to
    the penny. Two such records (equal months) give neither.
- **Into your bank** is a salary credit (category *salary*, money in) between the period's end −
  10 days and the later of the pay date and the period's end + 10 days (`PAY_MATCH_DAYS`). A
  payslip that prints no period (a last one, dated the day you left) is looked for 10 days either
  side of the pay date on HMRC's record of it, when it has one. Each credit is used once, found in
  these passes over the year's payslips in date order (`pairPay`):
  1. one from the job: its text names the job (any name it comes under) or carries your payroll
     number there (5 characters or more, not inside a longer number). First one within £1 of
     *after these*, so no payslip takes another's own payment. Then pay brought forward (before
     Christmas, say): exactly *after these*, to the penny, earlier in the pay period than those
     days, the nearest the pay date. Then, before the closest to *after these*, **pay advanced**
     (below). Then the closest to *after these*;
  2. else one of exactly *after these*, to the penny, whatever name the bank gives it (an
     employer's payroll often pays under a group company's name), the nearest the pay date;
  3. pay you said is owed, arriving late: a credit from the job of exactly *after these*, after
     the period's days, for the oldest owed period first. A credit naming the period's month is
     taken first.
- **Pay advanced.** A payslip read in full whose deductions take back a salary advance (a line
  like "Salary Advance Deduction" or "Advance of pay", `ADVANCE_LINE`; an advance of a season
  ticket, a bike or a loan is not pay) was partly paid early. For each such line, the advance is a
  salary credit not yet used of exactly the line's amount, to the penny, from 62 days before the
  pay period's start (`ADVANCE_DAYS`) to its pay date, even when the period ends later. Take the
  latest match from the job, or the latest match under any name if none names the job
  (another company in the group may send the advance). It is
  that payslip's pay: shown beside the credit that paid its net, counted in the year's *into your
  bank*, and never pay with no payslip (nor, for the tax band, salary received: §11). Its net is
  still the one the payslip prints, so the status is the net credit's. An advance taken back over
  several payslips is not followed.
- **Status**, first that applies:
  1. **nothing due**: *after these* is £0 or less (a £0 payslip, or one an advance paid in full); no
     payment is looked for;
  2. **paid**: the credit is within £1 of *after these*. Pay you said was owed that came after
     the period's days says it arrived late;
  3. **differs**: it is not. The difference is other deductions the reader did not list (a cycle
     scheme, say) or an adjustment;
  4. **owed**: you said its pay is owed to you, and none has come. You say so on the Pay tab (the
     job's `owed`), or by telling the app it had not arrived: an active context record with
     `detail.event` `pay_not_received` whose `attributes.employer` is the job and whose days
     (`from` to `to`) the period ends in;
  5. **due**: the pay date has not come;
  6. **not seen**: none was found. The note says whether your bank data covers those days, in
     the accounts the employer's pay goes into, else any your salary goes into.
- Salary credits no payslip explains are pay with no payslip, listed under the job their text names
  (or whose payroll number it carries), else the employer the same payer paid (the nearest such
  payment), else their own name.
- **HMRC's record beside each month**: each `payment` record of the year goes beside the payslip it
  is the record of (above), else the month of the same tax month (month 1 runs 6 April to 5 May),
  a payslip's month first. A record no month has is a pay date with no payslip imported; one with
  no pay and no tax is nothing paid.
- **Tax on HMRC's code** (`taxChecks`): for each month with HMRC's record, in pay-date order, the
  tax HMRC's code would take (`payeTax`, below) on the record's taxable pay, with the record's
  earlier pay and tax in the year for a cumulative code. The code is the one in force: the latest
  `tax-code` record for the job issued at least 14 days before the pay date (`CODE_NOTICE_DAYS`; an
  employer works a new code from the first pay day after it gets the notice, and runs the payroll a
  while before). When it differs from the tax taken by more than £1, the month says so, with the
  code and when it was issued.
- **Payslips in full** (`analytics/payslips.ts`, `payslips.jsonl`). A payslip read in full keeps
  every line, its totals and its year-to-date column. Its pay period's figures are the ones the
  calculations above use; the record adds:
  - **Net pay**: the net the payslip prints is the pay looked for in the bank (*after these* is
    then that net, and the Pay tab says it is printed), so deductions that are not tax figures (a
    cycle scheme) never show as a difference.
  - **Payslips not imported**: a payroll's year to date of pay is the sum of its payslips that tax
    year. So the first payslip imported, less its own pay, is pay on earlier payslips; and a rise
    between two that is more than the later one's pay is pay on payslips between them. Each gap is
    shown under the job, with its amount.
  - **What the employer paid on top** in a period (its NI and pension): as printed, else the year
    to date's whole value on the year's first payslip (with no pay before it), else its rise from
    the payslip before, when nothing is missing between them.
  - Each month shows the tax code and NI category letter its payslip prints, and the document it
    was read from when that is kept (the payslip's import, else its figures'), to open beside it.
- **Owed pay** (`owedPayslips`): periods of this tax year and the last that you said are owed (either way),
  with no pay yet, count in the Overview's owed line (their *after these* and gross) beside
  timesheet work not yet paid. They are never the next payment expected: that is the timesheet
  work's.
- **Year so far** adds up each column; *into your bank* adds each month's advances to its credit. Beside it is the employer's document for the year (§11, "One
  source per employer and year"): its P60 or another figure for the whole year, else the latest one
  to a date (a P45, an HMRC page). Its pay, tax and NI are shown, and whether the payslips paid by
  its date (with 10 days for a pay date to move) add up to it:
  - they do when their tax and NI are within £1 of the document's. Its pay can still be less than
    their gross by the pension taken before tax (a net pay arrangement): that is said;
  - payslip tax short of the document's means payslips are missing; more than it, they need
    checking (a refund on a payslip not imported, say).
- A payslip or P60 names its employer as the document does. On the review page the payer can be
  renamed for all of a document's figures, so a payslip that prints a group name and a P60 that
  prints the employing company count as one employer.

### Earned pay (`analytics/earned.ts`)

A timesheet gives `earned_pay` figures: what a period's work earned, before it is paid. They are
followed to the payslip that paid them and to the bank. They are never income for tax: the
payslip that pays them is, in the tax year it is paid.

- **The figure that counts** for one timesheet (payer and role) and period is the one committed
  last (`effectiveEarned`).
- **Payroll.** A figure is paid through its job (`employmentId`), else `paidBy` (the employer as
  its payslips name it), else its own payer; names compare as `payerKey` does.
- **Which payslip paid which months** (`matchEarned`), payslips in order of their period's end:
  - a payslip with gross > 0 pays the run of consecutive unpaid months, oldest first, all ending
    by the payslip's own end, whose earned pay adds up to its gross to the penny: the first such
    run, then the shortest;
  - a £0 payslip pays nothing. A month the usual delay put on it is noted as not on it (a
    timesheet that went in late);
  - a payslip no run adds up to (expenses, a bonus, a correction) pays none of them.
- **The delay** *L*, in months, from the work to the payslip that pays it: yours (the job's
  `payLagMonths`, set on the Pay tab; for a payroll with no job yet, `profile.employers`), else
  learned from the latest payslip that paid some months (its month − the month of the latest work
  on it).
- **What is owed**: the months no payslip paid. Each is expected with the payslip of month
  max(work month + *L*, the month after this payroll's latest payslip), so a late timesheet's month
  comes with the next payslip. Months expected on the same payslip are one expected payment. With
  no *L* the month is unknown.
- **Pay day**: the day of the month this payroll's pay last reached the bank, else its latest
  payslip's date, in the expected month (its last day when shorter); a Saturday or Sunday becomes
  the Friday before. Bank holidays are not known.
- **Status** of an expected payment, first that applies:
  1. **arrived**: a salary credit no payslip explains, from a name the bank gave this payroll's
     earlier pay (or naming it), after the latest work it pays and no more than 15 days before the
     pay day. It is no longer owed; the Pay tab lists the credit under the payroll and says what
     it is for;
  2. **late**: the pay day has passed;
  3. **owed**.

### Expected pay (`analytics/earned.ts`, `shared/paye.ts`)

The deductions on an expected payment are estimates, labelled as such. *G* is its gross and the
pay day is *D*.

- **NI** (employee Class 1, category A, `employeeNi`): 8% of *G* between the monthly primary
  threshold and upper earnings limit, 2% above (`uk.ts`, `employeeNi`), to the penny, a half penny
  down. NI is worked out pay period by pay period, never over the year.
- **Tax basis** (`taxBasis`), judged by this payroll's latest payslip with pay and a tax figure,
  and the others that tax year printing the same code (when it prints none that reads as a code,
  the others with none that does). Each payslip's year to date is the payslips paid before it, or
  the same day for an earlier period. Payslips
  often print a code without the M1 that the payroll works by, so a printed code is checked, never
  taken on trust. The candidates:
  1. the tax code it prints (`taxCode`) cumulatively, then on a month-1 basis (only month 1 when
     it is printed with W1, M1 or X);
  2. else, with no code printed or one that does not read as a code, the standard code (personal
     allowance ÷ 10, `1257L`) on a month-1 basis, then cumulatively. It does not give the tax of a
     payslip where more was due than half the pay (the limit under PAYE below): any code with enough
     tax behind takes that half, so it does not say which code it was;

  each with the pension in the taxed pay, then with the payslip's pension taken off before tax (a
  net pay arrangement), when it had one. Of those that give the latest payslip's tax within £1, the
  one that gives the most of the judged payslips' tax within £1, then the least error over them
  all, then the first in that order. The estimate says so when another fits exactly as well (as
  many payslips, the same total error) and gives this payment different tax (by more than £1), and
  when a code printed without M1 is read as month 1 on fewer than two payslips whose tax no
  cumulative candidate gives (pay from an earlier job carried into a cumulative code can look the
  same).
  A printed code that gives the tax on no basis is still used, as printed, and the estimate says
  its tax may be off. With no printed code and none giving the tax, there is no tax estimate.
- **PAYE** (`payeTax`), England, Wales and Northern Ireland rates; a Scottish code is not worked
  out:
  - allowance for *m* months = (code number × 10 + 9) × *m* ÷ 12 (none for `0T`), *m* = 1 on a
    month-1 basis, else the tax month of *D* (month 1 runs 6 April to 5 May);
  - taxable = ⌊pay − allowance⌋ in whole pounds, pay being *G* (less its pension when the basis
    takes it before tax), or on a cumulative code that plus this payroll's earlier pay in the tax
    year, taken the same way (a K code adds the allowance instead);
  - on a cumulative code, the payments expected before this one in the same tax year count too:
    their taxable pay (before the allowance, less the pension when the basis takes it before tax)
    as earlier pay, and their estimated tax as tax already paid;
  - tax = 20% up to ⌈basic-rate band × *m* ÷ 12⌉, 40% up to ⌈additional-rate threshold × *m* ÷
    12⌉ (in taxable pay, as the bands in §11 are), 45% above; BR, D0 and D1 tax everything at one rate; NT
    nothing;
  - this payment's tax = that − the tax already paid in the year (cumulative codes; negative is a
    refund). Tax taken is at most half of the pay taxed, rounded down to the penny, and nothing
    when that pay is zero or less (before 6 April 2015, K codes only); a refund is not limited.
- **Pension**: the latest payslip's pension ÷ its gross × *G*, to the penny, when it had one.
- **Student loan**: not estimated; said when the latest payslip had one.
- **Take-home** = *G* − tax − NI − pension, when tax and NI are both estimated.
- **Paid at once**: when one payment pays two months or more, the same deductions with each
  month's pay as a payment of its own on *D*. NI adds what the extra threshold would have spared;
  a month-1 code taxes each alone; a cumulative code's tax is the same either way. The difference
  is shown: the NI part is never refunded, the tax part is settled after the tax year.

## 18. The month in review (`analytics/month.ts`)

A month's figures, by fixed rules (`MONTH_RULES`), for the Overview's month card
(`GET /api/month/:month`) and the month in review's digest alike. A month is **complete** when every
account has data for at least 90% of its days (§3); a month's comparisons use complete months only.

**Money in** is the month's income (§14) in four lines, with borrowing apart:

- **Pay:** salary and bonus. **Gifts received.** **Other income:** every other income category.
  **Uncategorised money in.**
- **Borrowed:** what a loan (any liability but a card) lent you or paid for you, each payment once:
  - a row on a loan that took its balance further into debt, not its interest or fees (a Tuition
    Fee Loan's payment to the university, a maintenance instalment's row);
  - money into another account from a loan whose own row isn't recorded yet (a credit linked to
    the loan as its other side, with no transfer link to a row of the loan's).
  Borrowing is never income; total money in = income + borrowed.

**Spending** (§14), in lines that add up to it to the penny, each payment in one:

- **Money back:** spending lines below zero (refunds, money paid back to you, a refund in its
  purchase's category).
- **Scheduled:** a payment one of your agreements schedules (paired with one of its payments, or
  filed by it).
- **Regular:** a payment in a regular-payment group (§10) as the groups stood at the month's end.
- **One-offs:** a payment of £250 or more (`oneOffMinimum`) to a payee you paid fewer than 3 times
  (`oneOffPriorPayments`) in the 365 days before it. Cash from a machine is nobody's.
- **Everyday:** the rest.

Each line is broken down by category group.

**Left over** = income − spending.

**Moved:** money between your current accounts and your others, by where it went (savings, ISAs, the
Lifetime ISA, pensions, investments, credit cards, loans, your company (a row paid for it or a loan,
whatever its category), or an account the app doesn't know): a
transfer's amount on the current account, by the other side's type. A loan's money in is borrowing,
not moved; current account to current account is neither. (Kept for older readers; the card and the
review use "Where it went".)

**Where it went** (`whereItWent`): left over + borrowed, item by item, adding up to it to the penny.
From the rows in the month on your cash accounts (current, savings, Premium Bonds) and cards:

- **Kept in current accounts and savings**: Σ rows on them, by account. Each account part names the
  account's type (`type`), so the month review gives **Kept as cash** and **Added to savings** a
  row each. A row with no account that moved is left out. When a row's total is below nothing it
  reads **Taken from cash** or **Taken from savings**, still negative, so the rows add up to the
  same total.
- **Paid off credit cards**: Σ rows on them (repayments less what was spent on them), by card.
- **Put into ISAs, pensions and investments**: each part of a row that is not income or spending
  (§14) whose other side is such an account, by account; plus income and spending on those
  accounts and any other that is neither cash, card nor loan (interest kept in a cash ISA).
- **Paid off loans**: borrowed − the rows' parts whose other side is a loan + income less spending
  on loans. A Tuition Fee Loan's payment to the university (borrowed and spent on the loan) and a
  maintenance instalment (borrowed and moved from the loan) each come to nothing.
- **Paid for or lent to your company**: Σ −amount of the rows on your cash accounts and cards
  marked as paid for a company of yours or a loan with it (§14), by company. When it paid back more
  than you paid or lent (a net below nothing), the line reads **Paid back by your company**.
- **Sent to accounts the app doesn't know**: each part of a row that is not income or spending and
  has no other side among your accounts, by payee (your own Revolut, a transfer to yourself). A transfer
  between two of your accounts that you own different shares of (into a joint account, a joint investment
  account or a joint mortgage, or out of one) is here for the part that became, or was, the other owner's
  (§2, "Joint accounts"), as "The other owner's share of …"; the item for the other account has your share.
  When more came back from them than went (a withdrawal from an exchange), the net is negative
  and the line reads **Came back from accounts the app doesn't know**.
- **Not placed**: what is left: a transfer between your accounts whose other side falls in the next
  month, or a row the app cannot place. Shown so the items always add up.

**By category** (`categories`): spending in each category, its refunds netted off (§14: an expense
category's money in), money paid back apart (it is the money-back line); and the same by category
group. Each group, and the 12 largest categories (`topCategories`), with its compared (below) and the
12 months up to the month, each marked whether it counts for typical.

**Worth:** the estate (§9) on the day before the month and on its last day, by group, and each
account's value at both ends with what the end value rests on (§9, `basis`). A value at market
that published prices did not shape, resting on a valuation more than 31 days before the month's
end (`valuationDays`), worked back from a later one, or shared out between two by days, is marked
`oldValuation`: its change is not the month's. One shaped by prices (`basis.prices`) is the month's,
estimated. When either day has a balance other than zero in a currency with no exchange rate (§2),
the change is not known: it is empty, as is the rest of its split, and `missingRates` names the
currency on the card, in Ask and in the review's digest.

**Worth split** (`worth.split`): the change in worth, four ways that add up to it to the penny:

- **Left over** (`saved`): income less spending (above).
- **From outside** (`fromOutside`): employer pension payments, tax relief and government bonuses
  (`employer-contribution`, `tax-relief`, `government-bonus`) paid into your accounts in the month.
- **From outside** counts whatever a value rests on: an employer's payment into a pension valued a
  year ago is still money from outside.
- **Market** (`market`): for each value at market whose two ends rest on valuations of their own (at
  the end, one inside the month; at the start, one at most 31 days before it; neither worked back
  from a later one nor shared out between two; or a value from the holdings' prices on the day): its
  change less its external flows in the month (§12: what was paid in or taken out, in pounds at its
  rate) and less what came from outside. What your other accounts sent it between the two valuations,
  by their rows naming it, counts too, when the row is a transfer (not income or spending) and the
  account has no row of its own for it (linked, or the same amount within 10 days): an account valued
  from screenshots, or one whose statements stop short of the month. The engine moves a value on by
  its own rows, never by these, so they count between its valuations, not by the calendar.
- **The rest** (`other`): the change less the three. It holds borrowing (a loan the estate leaves
  out lent or paid for something), money to or from accounts the app doesn't hold, a transfer whose
  other side falls in another month, what exchange rates did to cash in another currency (§2), and the
  change in a value resting on a valuation from another time. `otherOwners` is the part of it that moving
  money into joint accounts left with their other owners (negative), or moving it out brought you. With only cash accounts, and transfers between them, it is nothing. A row paid for your
  company or lent to it is not in left over; its director's loan account (§9) holds it, so the rest
  is nothing for it, and without one it is in the rest (money to an account the app doesn't hold).

**Cash cover** (`runway`): the cash you could reach at once at the month's end (the estate's "now"
access group, §9) over typical spending (the median of the complete months among the 12 before),
to one decimal place; none without such a month.

**Who a payment was with** (`personOf`, for the review): the name you saved the person by (§10),
else the name the bank gives, out of capitals.

**Quality:**

- uncategorised spending and money in, with their shares;
- payments with people (§10) in the month not decided by you, a rule or an agreement (count, in and
  out), and cash and cheques paid in likewise (count and amount);
- spending and money in categorised from a guess, the bank's category or the reader's suggestion,
  that you haven't confirmed (§10, "Guesses to check"), with their shares. People's payments and cash
  and cheques paid in are counted above instead.

**Compared:** each line, spending and left over against the complete months among the 12 before
(`historyMonths`): their median (the mean of the middle two for an even count), lowest and highest,
and how many there were; and the same month a year before, when complete. None when no month before
is complete.

**Payees:** those paid this month and not in the 365 days before (people's payments apart), the
largest first; regular payments that started this month (their first payment), stopped (not active
at the month's end, the next one due in it) or changed price in it.

**Coming:** your agreements' payments due in the 60 days after the month (`comingDays`), in and out,
not cancelled.

**Derived figures** (`derivedFigures`, `agents/digest.ts`; the digest's `derived`, for the review): the
differences and sums a review quotes, worked out in pence and each named, so that the review never adds
up and every figure it writes can be looked up. Each is none when what it compares with is not there.

- `spendingVsMedian`, `spendingVsLastYear`: the month's spending less its median, and less the same month
  a year before (Compared, above); `leftOverVsMedian`: left over less its median.
- `spendingVsLastMonth`, `incomeVsLastMonth`, `leftOverVsLastMonth`: less the month before, when every
  account has data for all of that month.
- `spendingWithoutOneOffs`, `spendingWithoutLargest`: spending less the one-offs line, and less its
  largest payment.
- `worthChangeWithoutMarket`: the change in worth less the market's part of the split.
- `year`: income, spending and left over of the complete months among the 12 up to and including this
  one, added up, and how many there were (`monthsCounted`).
- `categories`: each category group and top category's spending less its median, less the month before
  and less the same month a year before.

## 19. Ask's tools (`server/ask-tools.ts`)

What the model is given to quote, so it never adds up itself (ARCHITECTURE.md, "Ask"). Spending
and money in are §14's, through `flows`; every sum is in integer pence.

- **Totals of flows:** `total` = Σ minor (refunds negative), `paid` = Σ of the positive ones,
  `refunds` = −Σ of the negative ones, so `total = paid − refunds`; `payments` = how many.
- **Months in a period** (`monthsIn`): each calendar month it touches counts its share of days in
  the period, `(days in the period) ÷ (days in the month)`, summed, to 2 dp. A period running past
  today counts to today.
- **Average a month:** `total ÷ months`, rounded to the penny.
- **In pounds** (§2): a row on an account in another currency counts at its rate, its own amount beside
  it (`ownCurrency`); rows with no rate are counted and said (`notInPounds`), and in no total.
- **Your rows only:** `sum` finds the rows `find_transactions` can. A company's id is not found, and a
  call with no row of yours is refused.
- **By month** (`spending_by`): every month from the period's start to today, each with its totals,
  the part of the month it covers, and `complete` when every account asked about (else every
  account with payments) has data for all of it (§3, missing days) and it has ended. `byYear` gives
  each year's totals, months, average a month, and how many months were complete.
- **Compare:** the period against another, by default the same dates 12 months earlier
  (`addMonths(−12)`). Each side's totals, months, average a month, whether it is complete (with the
  missing days); `difference = total − compared total`; `changePercent = difference ÷ compared
  total × 100`, to 1 dp, none when the compared total is 0; a note when the two differ in length.
  The 10 categories whose difference is largest either way.
- **A search's years** (`find_transactions`, when it spans more than one): money in, out and net for
  each year of the rows matched. A row marked as money with your company says so (`company`: its name
  and what it was), so a paid-for or loan row in the totals is never read as spending.
- **Nothing for a day to come:** `balances` takes a day to today and `month` a month to this one, and
  refuses a later one (today's balance is not January's); `coverage` counts missing days to today alone.
- **Set aside** (`set_aside`, only when something is set aside): §21's figures as the page gives
  them; `everydayTotal` includes money on its way, and `setAside` is the pots' sum.
- **A page's own figures** (`server/ask-views.ts`: `investments`, `tax_year`, `self_assessment`, `pay`,
  `projection`, `commitments`, `plans`): §5, §7–§12, §15–§17 and §20 as the pages give them. The only sums made
  here, in integer pence, are of what one page lists: the accounts asked about, a job's payslips, the
  regular payments' costs, an agreement's payments still to come. Rates are given in per cent, to 2 dp.
  Lists are cut by whole rows, with how many are left out (`…LeftOut`) beside them.
  `self_assessment` gives what to pay each way the return's page does (§20): directly, with the first payment on
  account that is in January's, or a credit when an overpayment is more than that payment; and through the tax
  code, with what is still due in January and July.
- **Cut to size** (`fitResult`): totals and `byYear` come before the lists. A result over 12,000
  characters loses whole entries of its longest list (the earliest months; the last of any other
  list), and `cut` says which list and how many. It is always whole JSON.
- **A figure the app computed** (`markFigures`, `server/ask-figures.ts`): one whose every number and date
  is a typed value in the result of the step it names (any step when it names none). An answer with any
  other figure has its confidence set to low, and says so.
  - Typed values are the result's numbers: money with its currency, a count or per cent (by its field),
    and its amounts in another currency. Digits in a date, an id or a description are never one: £30 is
    not the 30th, nor 25% the 25th.
  - **Never one still to come.** Values under a field called `projected` (a goal's date, a pension's
    income, what charges will have cost), and all of the projection tool's result, today's figures in it
    included, are the app's model's. A figure found only there is `projected`, not computed; "(projected)"
    is added to its name unless it says so already; and the answer carries the label (ARCHITECTURE.md, "Ask").
    It is not the model's own either, so it lowers nothing.
    - One amount can be both (a rent paid already is what its month is heading for). A figure whose words
      speak of a time to come ("in five years", "at age 60", "by the end of December", a day after today) is
      looked for among the projected values first, then among those of now: a payment due next month is no
      projection. "Estimated" or "likely" is enough to look there first, unless the figure says "today".
    - It is looked for there as it is rounded: "£250k" in 2050 is the projected £250,431.12, though today's
      value is £250,000 exactly. A figure written with pence is matched to the penny.
    - One that says it is a projection or a forecast is never computed. It is projected when any step
      projects it, whichever step it names, and the model's own when none does.
    - What things are called says nothing of when: a "Garden project", or a goal or fund whose name in the
      result has a year in it.
  - The same amount to the penny, of the same kind and currency. With no unit, a number may be a count
    or pounds.
  - The same sign: +£412.50 is not −412.50. A negative value matches only with a minus, or words for money
    out ("spent", "money out", "fees") and none for money in; a negative difference or change, only with a
    minus or "less". So "Interest £412.50" is not money out of £412.50. Nor is a money-in value matched as
    spending, or spending as income.
  - What a tax return comes to is yours to pay or due back to you, and one is never taken for the other: a
    refund of £407.20 is not "Tax owed £407.20", nor a bill "Refund £407.20". Its balance is above nothing when
    you owe, the other way round from money of yours; HMRC's own figures go by its outcome. "Due" and
    "outstanding" are yours to pay unless other words say it is coming back ("Refund due", "Due from HMRC"),
    and who pays whom is read from the words: "Payable by HMRC" and "HMRC must pay you" are a refund,
    "Payable to HMRC" and "To be paid" a bill, "To be paid to you" a refund. "HMRC will repay you" is a refund,
    but "You must repay HMRC", "Repayment to HMRC", "Tax to return to HMRC" and "Repayment you must make" are a
    bill. A figure whose words say neither ("Balance"), or both, or that has a sign, has the ordinary sign check
    alone.
  - What was paid on account or taken off already is neither a refund nor still to pay: £8,000 paid on account
    is "Payments on account already made £8,000", never "Refund due £8,000", "Left to pay £8,000", "Tax owed
    £8,000" or "Pay HMRC £8,000": only words that say it was paid or taken off are of it. Nor is what is still to pay, or due
    back, "Tax deducted at source", "Paid on account" or "already paid". The tax for the whole year can be called due or a
    bill, never a refund, what is left to pay or already paid, unless another figure of the return is that
    and the same amount.
  - A figure called a loss ("loss", "lost", "negative", "less than paid in", "below paid in") is never
    positive investment growth, and matches negative growth written without a minus. One called a gain
    ("gain", "gained", "profit", "positive", "more than paid in") is negative growth only when written with
    one. A figure that says both ("gain/loss"), or gives amounts of different signs, has the ordinary sign
    check alone, as has one with any other word: "up", "down" and "fell" are as often of a date, a debt or
    an earlier year. Known limits: the word may be about something else, so "Growth after last year's loss
    £75" is not matched with growth of £75, and "Lost luggage £75" is matched with a fall of £75; a loss
    of the same size as positive growth is not matched, even when another value (a yearly return) is that loss;
    and a total is not told from one account's, so "Total investment loss £75" is matched with one account's.
  - When one object of a result gives both `paidIn` and `value`, an amount on its own called just "Paid in" is
    compared only with that result's `paidIn` fields, and one called "Value" or "Investment value" only with its
    `value` fields and what it projects. With anything more said in the figure ("£600 in pensions"), or in
    another result, nothing changes, so a swap written that way is not caught.
  - The value it is called: a figure labelled net, balance, change or difference, average, net worth,
    spendable or set aside is compared only with the values of that name (`METRICS`). Net worth is the
    estate's total, not its assets; "net of refunds" is what was spent less refunds, not what was paid.
  - What the result is about: the totals of `spending_by`, and of `compare` when it measures spending, are
    never income or wages; those of `compare` on money in are never spending.
  - "£2k" is £2,000 and "£2 million" £2,000,000, to the penny; other letters joined to a number match
    nothing.
  - A date in a figure is matched with the result's dates, as a day, a month or a year. Digits after a
    currency are an amount: "£25 March 2026" is £25, not the 25th.

## 20. A Self Assessment return, box by box (`analytics/taxreturn.ts`, `shared/taxcalc.ts`)

For a tax year whose forms are in the catalogue (`shared/saforms.ts`: the 2025–26 forms; a later
year uses the latest forms, saying so), Tax → Self Assessment prep is the return itself: each box
with HMRC's wording, the figure to enter, where it came from, and the tax worked out from the boxes.
Earlier years keep the section-by-section prep (§11).

**Each box** is, in order:

1. your entry (`returns.json`, keyed `TR3:2`, `SA102:job-oak:2`, `q:gift-aid`): a value, or a nil
   you confirmed (null);
2. else the records' figure: the same working as the rest of the app (pay and tax by job from the
   one source that counts, §11; interest and dividends as on Tax → Allowances), with a trace of
   every figure, transaction or HMRC record it adds up, and **to check** where the records may be
   short (a figure so far, days no document covers);
3. else **missing** when the box is needed (pay, tax for a job, a director's Yes or No, the close
   company boxes), or blank when it does not apply.

HMRC takes a minus only in SA102 box 2 and TR 3 box 12, for tax refunded, and no other is saved. One saved before
that was refused, or that the records come to, is counted as it is and **to check**, saying so: −£500 in TR 3 box 19
lowers the year's tax until you change it. It is listed on its own box even where another box lists what the
page lacks: −£500 in SA108 box 24, beside a sale with no purchase, which is on box 26.

A nil the records show for certain (no student loan due) is a nil; a gap is never one. Where the
form needs a figure or an answer (pay, a director's Yes or No, the close company's name, number and
shareholding), a nil is refused and the box stays missing; a nil for the close company's dividends
is entered as 0, and for a PAYE reference as "None". Online the figure is pounds and pence; on paper the form's rounding: income
down, expenses and tax paid up, whole pounds.

**Questions** decide which boxes apply: answered by you, suggested from the records (shown as a
suggestion, with why), or open. A Yes that opens boxes needs their figures (pensions or benefits,
other income, Gift Aid, Child Benefit, the coding notice amounts) before the return is ready, and
the jobs listed must be confirmed as all of them. Property is suggested as a Yes only when the year's
`rental_income` figures come to more than the property allowance, £1,000. Otherwise the question is left
open and says what was found: £300 is no Yes, and no No either, since a document can give rent after
costs, or one let of several. A Yes to something Counting House does not prepare (self-employment,
property, partnerships, trusts, residence, the Additional information pages, crypto, a directorship
with no pay, foreign income other than platform dividends, the less common boxes, capital gains your trades do
not give (§24) and their special rates) is shown as outside its coverage.

**Other currencies** (`taxCurrencies`, `analytics/tax-currencies.ts`). Each thing a return asks about is taken
by itself: a job's pay and the tax taken off it (from the one source that counts, so never a payslip and a
P60 both), take-home pay and bonuses no document covers, interest, dividends, side income, rent, other income,
benefits, sales, gains and losses, student loan repayments, pension contributions, Gift Aid and Child Benefit.

- **With no exchange rate** it is in no box. It is listed as missing, with its amount in its own currency
  and what settles it, so the return is not ready. Its box (SA102 boxes 1 and 2, TR 3 boxes 2 and 4, SA108
  box 24…) is to check and left empty, with a note: never a nil, nor £0.00. The Capital Gains page is there
  to enter what sales raised, and any gains or losses, with or without the sales in your records, and TR 2's
  question on it is open until you do. When your figures are under the limits, nothing else on it is needed.
  - What is counted another way is not left out: a dividend voucher a credit in pounds paid. An account's
    payments and its certificate are one amount; a certificate whose account's payments in pounds are counted
    is to check in its box (§11).
  - Interest and dividends of an ISA or a pension are taxed nowhere, so they are in none of this, with a rate
    or without (`sheltered`), and nor are an employer's pension contributions.
- **With one**, it is in pounds at that rate, and a question asks whether you have checked it. Yes settles it
  for that rate, No leaves it to check, and another rate is asked about again. What was sold needs two rates, on
  the day it was bought and the day it was sold (HMRC's CG78310). The question says which kind of rate it was
  (§2, "Exchange rates"):
  - the one rate in Settings, whatever its day (`q:exchange-rate:USD:0.75`). Once the currency has published
    rates, the question is of that rate and the days it stands in for (`…:0.75-1a2b3c4d`): a rate published
    since can move a day onto it or off it, and that is asked about again;
  - published rates, each for the payment's own day, with the lowest and highest used, and how old the oldest
    was when it is more than 5 days (`q:exchange-rate:USD:dated-1a2b3c4d`);
  - the first published rate, for payments before it (`later-…`, said to be from after their day), or an old one
    with none nearer (`older-…`).

  The name after the kind is of the very rates, and their days, that the year's records are turned into pounds
  at (`ratesUsed`), whether or not a figure of yours settles some of them. So it is asked again when one of them
  changes or another is used, never because a rate no figure rests on did, nor as you fill in the return.
- **Your own figure in its box**, or your answer to its question, settles it: nothing is left out and no rate
  is asked about. No other box does:
  - interest is settled by TR 3 box 2 alone, not by boxes 1 or 3 beside it, and UK dividends by box 4 alone,
    not by box 5;
  - foreign dividends are settled country by country, by column B of that row of the Foreign page and, for the
    tax taken off them, column C (TR 3 boxes 6 and 7 when they go there): never by box 4;
  - "None" says that it all goes elsewhere. With no exchange rate it is taken in box 2 only once box 1 or 3 has
    a figure, and in box 4 only once box 5 has; it is refused for a country's dividends and the tax on them,
    and for what recorded sales raised.
- Self Assessment prep's figures are the records' alone, so nothing on the return settles anything there: its
  amounts, its notes and what HMRC may need to hear of stay as they were. A rate on its checklist is done once
  you have checked it, or once nothing on the return rests on it.
- Self Assessment prep notes the same beside each figure. Income and sales with no rate are among what may
  mean you need to file, and (interest alone apart) what HMRC may need to hear of. Tax taken off, reliefs
  and losses are not: they are no income. A rate does not take away what HMRC may need to hear of: pay and
  bonuses in another currency that no document covers stay among it, and so do dividends to check that could
  take the year over the dividend allowance.

**Pages**:

- TR 2's page questions follow from the answers and the pages (Q5 Foreign when the foreign
  dividends need the Foreign page, or you had other income from abroad. That is open while TR 3 box 3 holds up
  to £2,000 of untaxed foreign interest, which needs no page if it is all you had; Q7 when proceeds are
  over £50,000, gains over the annual exempt amount, or a loss is to be claimed). Q1's number of Employment pages is the jobs here, and one more, to
  check, when you were a director of another company: the question does not ask how many.
- SA102, one per job: pay, tax, PAYE reference, name; box 6 (director) must be answered for every
  job; for a director of a close company, boxes 7.1–7.4 from the company in the records (the one linked to
  the job, else of the job's own name, else of another name it goes by that is no other job's; the first of
  several, to check): its name
  and number, its dividends to you in the year (0 when none: the form says to enter it; they are
  in TR 3 box 4 too), and your shares as a share of all its shares (check: the form wants it by
  nominal value, at its highest in the year).
- TR 3: box 2, interest outside ISAs and pensions; box 4, UK dividends.
- **Foreign dividends on a platform**: each payment carrying an ISIN is split: GB ISINs are UK
  dividends (box 4); the rest go by country, the dividend being the credit plus the withholding tax
  it records (`taxWithheld`). That is turned into the account's currency at the payment's own exchange rate,
  whichever way round it was printed; on Freetrade's list, by what the rest of the dividend came to
  (tax × paid in ÷ net distribution). The rate printed is for the currency the share is priced in, so tax in
  another never takes it, and with no units or price to say which way round it was printed it is not used.
  With no rate for the tax on the payment it takes the one for its day (§2), which the return then has you check
  as it does any other, whatever currency the account is in. With none at all it is said beside columns B and C
  (beside box 4 for a UK company's), never passed over, and the £500 below is not known to be met. Used only when the payments add up to
  the platform's statement for the year within 5p: whole, and in the account's own currency when the statement
  is in it, before anything is turned into pounds or shared, since rows rounded or at their own days' rates
  would no longer come to it. A statement they add up to in a currency with published rates counts by them, each
  at its own day's rate, here and on Tax → Allowances alike; a joint account's are then your share, on the
  running total, so the countries add up to it (or, with no statement, every dividend payment
  carries an ISIN and they make up the account's dividends); otherwise they stay in box 4, marked to
  check. With all dividends within £500 they go in TR 3 boxes 6 and 7 (after the foreign tax, which
  is then not credited); above that on the Foreign page (SA106), one row per country, claiming
  Foreign Tax Credit Relief where tax was taken off (column F = column B; without the claim, B less
  C). Column A is the three-letter code HMRC's notes list for the ISIN's country (`PT` is `PRT`); an ISIN
  of no listed country (`XS`) leaves it for you to give. Column C is held to the treaty rate (below).
  Column F and box 6 follow the final B, C and E. A document that gives
  its share's ISIN, or prints one alone, is that
  country's. A code is an ISIN only with a country's two letters and a right check digit (ISO 6166,
  `shared/isin.ts`), and never when it is `INV`, `REF` or the like and nine digits: a voucher's number has the
  same shape, and one in ten the right digit by chance.
  - **With no exchange rate** they are split the same way (`foreignDividends`): every payment with a foreign
    ISIN is its country's, whatever statement it is in, and its row is there for you to give columns B (with
    the tax: US$17,000 paid in after US$3,000 is US$20,000) and C in pounds. A statement its payments add up to
    is those payments; one they do not explain, and what has no ISIN, is left to box 4. Payments a statement
    in pounds stands for are counted with it in box 4, and are said to be: B takes them out of there. Tax in a
    third currency is in column C in pounds when that one has a rate, and is left out in its own when it has none.
  - **The treaty rate** (`treatyLimit`; UK_RULES.md, "Foreign tax on dividends"). Column C, and so the relief, is
    the lower of the tax taken off and what the country's treaty with the UK allows: for each payment,
    min(tax, rate × the dividend before tax), added up. £300 off £1,000 at 15% is £150 in column C; the other £150
    is over the rate, for you to reclaim from that country. Column B stays £1,000.
    - The rate is 15% until you answer the country's question (`q:treaty-rate:USA`): 0%, 5%, 10%, 12.5%, 15%, 20%,
      25%, or no limit, which takes all the tax. While an assumed 15% holds tax back, column C is to check.
      Confirming 15%, or choosing another, settles it. Tax within the rate needs no answer.
    - It is payment by payment, as HS263 works the relief out: £300 off one £1,000 dividend and nothing off another
      is £150, not the £300 that 15% of £2,000 would let through.
    - A payment's tax was rounded to the penny before it got here, so a penny over the rate is not over it (at 0%,
      any is).
    - Where column B is your own smaller figure, C is also at most the rate on B (a penny a payment over is
      rounding), so nothing at £0. A payment in no pounds of its own, but with its tax in pounds, has what your
      column B leaves over the others: £100 off £1,000 and £300 off a dividend with no rate, with £2,000 in B, is
      £100 + £150 = £250. Without a B of yours its tax counts until there is one. At 0% none does, whatever it comes to.
    - Column C of your own is never changed: a note says when it is over the rate on B. The question is asked for
      tax that is only there too.
    - The page and the CSV give, by country, the rate, the tax taken off, what is in column C and what is not (£0
      when your own column C takes it all). The last is not known while some of a country's dividends or tax are in
      no box.
    - The country is named as column A has it, yours or your records'. The answer stays under the row's key, as its
      boxes do: with `TWN` in the column A of the row `USA`, `q:treaty-rate:USA` is the rate for Taiwan. Changing
      column A does not change the answer, so check it then.
    - Without the claim, column F is B less this column C. TR 3 boxes 6 and 7 are not held to a rate: that tax is
      not credited.
    - A planned year (Planning → Tax) credits the tax held to the same rates (§23).
  - A document to check is beside its own country's column B, and holds the return back there; a statement passed
    over for its payments, beside each box they are in.
  - While any dividend has no rate, or a foreign one is to check, the £500 is not known to be met: foreign
    dividends go on the Foreign page, and stay there once you have given yours. TR 2's Q5 is Yes with that page,
    and open while dividends with no rate do not say which country they are from.
- **A dividend on Freetrade's list before the tax taken off it** (its trade's `grossAmount`) = the cash paid in + the tax
  in the account's currency. The list gives the tax in the share's: tax × paid in ÷ net distribution, to the penny
  ($150 beside $850 paid in as £680 is £120, so £800). With no net distribution, tax in the account's currency is as
  printed and pence are ÷ 100; in any other currency it is not known, and is left out.
- TR 4 box 1 (relief at source, gross: `reliefAtSource`), box 5 (Gift Aid, when you say you gave under it). Box 1
  is SIPPs, personal pensions, accounts marked as relief at source, and any other pension whose statement shows
  relief. Never an account you marked as net pay or salary sacrifice, whatever its statement shows, nor a
  statement that names no account and may be money counted already (§14): the box is to check, and says which.
- TR 5: the student loan box when repayments were due before 6 April; Plan 5 has none for 2025/26.
- TR 6 box 1 (tax refunded in the year): asked, never assumed from a payment from HMRC, since a
  refund in the summer is usually the year before's.
- **SA108** (shares and funds), needed when gains before losses are over the exempt amount, proceeds (crypto's
  with them) are over £50,000, there is a loss to claim, or you say you sold something else. Boxes 23 to 27
  are your taxable accounts' added up, each by one of these (§24, "A year, account by account"):
  1. its trades, when every sale of its year is worked out. Box 25 is what was sold cost with the costs of buying and
     selling, so box 24 less box 25 is box 26 less box 27. Its platform's own figures are only noted beside them;
  2. else its platform's own figures for the year, always to check: it knows its own account alone;
  3. else the part its trades give, to check, each thing missing said once. A gain that cannot be worked out is left out
     and said, never put at the whole proceeds, and a box with nothing known in it is empty.

  Box 24 and the limit on proceeds are what every sale raised before the costs of selling, whichever of these its gain is from.
  A sale missing altogether (a share a platform no longer holds) leaves the page to check, and TR 2's Q7 open, in a year
  with no other sale too.

  When you say you sold something that is not in your records, the page is outside what the app works out until you add those
  sales (`cgt.json`) or give all five boxes yourself.

  Box 45 is the losses brought forward that bring boxes 26 and 27 down to the exempt amount, and box 47 what is left of
  them with this year's own; to check while any rests on your records alone, as HMRC counts only losses it was told of, or
  while this year's gains or an earlier year's are. With an earlier year's gains not known, each is empty unless they make no
  difference to it (§24, "A year").
  Each box carries the disposals behind it, with the shares each was matched with, their cost and the rates used. Your own
  figure stands over any of them; in boxes 45 and 47 it says so when it is not what your records come to, and in 26 and 27 when it taxes less than
  the sales here do. A figure of yours in any of them keeps the page open. When you gave income a fund kept (`cgt.json`), a question asks whether it is in the
  income boxes: it adds to the cost only because it is taxed as income.
- SA110 boxes 7–9 (underpaid tax in a tax code), when you say so.

**The calculation** (`computeTax`) reads the boxes as HMRC's online calculation does (HMRC's
"Calculate Tax and NIC" specification, 2025–26):

- income rounded down to whole pounds in HMRC's groups: each job's pay and tips, its benefits, its
  expenses rounded up (and no more than its pay and benefits); pensions and benefits together; other
  income net of its expenses; interest and dividends box by box; gains down and losses up; Gift Aid
  net up, grossed up, up again; tax taken off in pounds and pence;
- non-savings income, then savings, then dividends; the personal allowance less £1 for every £2 of
  adjusted net income over £100,000 (adjusted net income: total income less gross relief-at-source
  contributions and Gift Aid). What it is set against is the year's rule (`allowanceOrdering`):
  - to 2026/27 (`free`), split between non-savings income, savings and dividends in whichever way
    leaves the least tax, using all of it (searched across all three kinds, at the points where a rate
    changes: moving some off pay can keep interest within the savings allowance);
  - from 2027/28 (`other-income-first`), against pay, pensions and profits first, as far as they go;
    only what is left is split between property income, savings and dividends in whichever way leaves
    the least tax (searched where property income, savings, or the two together cross a limit).
    £30,000 of pay and £10,000 of interest: (£30,000 − £12,570) × 20% + (£10,000 − £1,000) × 24% =
    £5,646;
- property income: with pay to 2026/27; from 2027/28 at its own rates (`propertyTaxRates`), above other
  non-savings income and below savings in the bands. It uses up the starting rate for savings as pay
  does. A Scottish taxpayer's stays with their pay at the Scottish rates (UK_RULES.md, "Property
  income"). Relief for a landlord's finance costs is not worked out;
- the starting rate for savings (£5,000 less taxable non-savings income), the Personal Savings
  Allowance (£1,000; £500 once taxable income is over the basic rate limit, nil over the higher
  rate limit, for Scottish taxpayers too) and the dividend allowance, each at 0% but using up the
  band;
- bands widened by gross relief-at-source contributions (counted up to the higher of £3,600 and
  relevant earnings) and Gift Aid (a Scottish taxpayer's every band but the starter); each band's
  tax to the penny, rounded down;
- reducers: Marriage Allowance received (20% of it), and a transfer, apply only while no income is
  taxed above the basic rate (a Scottish taxpayer: above the intermediate rate), interest within the
  savings allowance apart, and no dividend allowance sits above the basic rate limit. Just over that
  limit the personal allowance covers dividends of up to £1,260 where that is enough: £50,000 of pay,
  £500 of interest and £200 of dividends is £7,526, less £252, not £7,486 with no claim; then Foreign
  Tax Credit Relief source by source (HS263): each the lower of its foreign tax and the UK tax on it,
  taken off the top of what is still counted (income tax after reducers, with the HICBC), in the
  order that gives most ([TIOPA 2010 s.36(3)](https://www.legislation.gov.uk/ukpga/2010/8/section/36)).
  For up to 12 sources that order is found exactly: sets of sources are built up one at a time,
  keeping the most relief any order of each gives. With more, only the 924 sets that lose the least
  foreign tax are kept at each step, so the relief may fall short of the most there is, but it is
  never less than taking the highest foreign rate first, the lowest first, or the order listed: ten
  sources of £2,000, five with £600 taken off and five with £100, on £35,000 of pay in 2025/26, get
  £2,407.49;
- the charge for Gift Aid's basic rate tax that income tax and capital gains tax do not cover;
- the High Income Child Benefit Charge: whole percentage points of adjusted net income over
  £60,000 (one per £200) times 1% of the benefit in whole pounds, at most the benefit, rounded down;
- Class 4 NI; capital gains tax (the year's losses, the annual exempt amount, then losses brought
  forward down to it; 18% within the basic rate band taxable income leaves, 24% above); student loan
  (9% of earned income, plus all unearned income once it is over £2,000, less gross relief-at-source
  contributions, over the plan's threshold, whole pounds down, less what employers took off). The
loan's earned income is its own: pay, tips and P11D boxes 12 and 16 less payrolled benefits (box
1.1), less expenses, with pensions; Jobseeker's Allowance and other income count as unearned.

**What is left to pay**: the liability, plus earlier years' tax the code collected (SA110 box 7),
less tax taken off at source (PAYE less any outstanding debt it collected, box 9, at most the
PAYE), less this year's tax already in next year's code (box 8), plus any tax HMRC refunded in the
year, less payments on account made (none when the year before had no return; otherwise yours). Payments on account for the next year are
half each of the income tax and Class 4 left after tax taken off (not capital gains tax or student
loans), the odd penny on the second, unless that is under £1,000 or under 20% of the year's income
tax and Class 4 (compared exactly). January's cash is the balance plus the first instalment, an
overpaid balance set against it. A balance over nil and under £3,000 can be collected through the
tax code after next when there is pay or a pension through PAYE, the return goes online by 30
December and TR 6 box 2 is blank: then it leaves the January payment and the instalments' base (HMRC
still decides whether the code can take it). The page shows both ways, and only the direct one with X in that
box. A Yes to UK property is said beside these figures, on the page and in the CSV: no rent is in them, and
with the tax on it the balance can reach £3,000. The records do not say which rent is a lodger's, so that warning and
the question's help both give the Rent a Room exception: when all of it is rent for furnished rooms in your own
home, up to £7,500 (`rentARoomLimit`; half, £3,750, if you share the income), it is tax-free, nothing is added, and
the answer is No, which clears the warning. Other rent over the £1,000 property allowance is a Yes.

The page's working and the CSV (`GET /api/self-assessment?format=csv`) give every step, so the tax
column adds up to the tax for the year and, from there, to what is left to pay (`settling`, those that
are not nil). What employers took off for a student loan is set against that loan's repayments only as
far as they go, and shows as that much. The CSV then has what to pay and when, each way the page shows:
the balance, both payments on account and January's total.

**Checks**: the return's pay against Tax → Pay, its interest and dividends against Tax →
Allowances, its tax band against Allowances' estimate, its tax on pay against HMRC's record of your
payments, and its balance against HMRC's working out of the year, each where there is one.

**Ready** when nothing is missing, to check, open, or outside what Counting House prepares.

## 21. Set aside (`analytics/earmarks.ts`)

Money in your everyday accounts that is spoken for (a pot: tax to pay, a loan meant for rent, money
you hold for someone), and what is yours to spend. Only with `data/earmarks.json`: without it,
nothing is worked out or shown. It is a sum over your payments; no model is involved.

**Accounts.**

- **Everyday:** where your money and the pots' mix: current accounts, and the cards paid from them
  (what you owe on a card counts against spendable at once).
- **Set aside:** everything in them is set aside, your own money moved in included.
- Each account counts to its own latest data, and the page shows the dates. An account whose latest
  data is older than `settings.staleAfterDays` (35 days unless you change it) is marked out of date;
  a closed one never is, and its dates are left out of the oldest and newest latest day.

**What a payment does.** Each payment in an everyday account, from a pot's start, has one or more
parts, each with an effect:

| Effect | In words | Set aside *N* |
|---|---|---|
| `source` | adds to the pot | + its signed amount |
| `use` | paid from the pot | + its signed amount (money out lowers *N*; a refund raises it) |
| `from-pot` | borrowed from the pot | + its amount (money from a set-aside account) |
| `to-pot` | put back into the pot | − its amount (money to a set-aside account) |
| `topped-up` | you topped up the pot | 0 (your money becomes set aside in the set-aside account) |
| `own-back` | your own money back | 0 |
| `own` | your own money | 0 |

So *N* = the pot's opening + Σ the signed parts with the first four effects. Whatever a payment's
parts don't cover is your own money.

**Which applies,** first to last:

1. **Your decision** for the payment (its parts, kept by transaction id in `earmarks.json`).
2. **A move between two everyday accounts** changes nothing: rows linked as a transfer, or two
   transfers (by category) of opposite amounts within 5 days, neither of them one you decided nor one
   with an account outside the everyday ones (a saver, a loan) on its other side. A row naming
   another everyday account with no other side found is on its way when that account's data ends
   before it (below); otherwise it counts as any payment does.
3. **The pot's rules,** in their order: the first whose conditions all hold. A rule can count only a
   share of a payment (a percent, rounded to the penny, or up to an amount), and a rule for money
   paid from the pot can be limited to what named rules adding to it brought in before, less what
   it has counted already (`limitTo`; a refund gives back what it took).
4. **A transfer with a set-aside account:** money in is borrowed from the pot; money out is put back
   into it, up to what the pot held that day (below).
5. Otherwise, your own money.

With several pots, every pot's rules come before any default: a payment goes to the first pot (in
the pots' order, started by its day) one of whose rules fits it. A transfer with a set-aside account
no rule fits goes to the first pot started by its day. A payment is counted in one pot only.

**A day.** Whatever order the rows of a day were recorded in, a day is taken in a fixed order: money
in first (sources, borrowing, refunds, a limited rule's refunds included); then money put back into
the pot by rules or decisions; then the transfers to set-aside accounts left to the default; then
money paid from the pot.

**More than the pot held.** The day's transfers to set-aside accounts left to the default are put
back up to what the pot held at that point (*H* = max(*N*, 0)).

- With *H* = 0 there is nothing to put back: they are you topping it up, and nothing is asked.
- If they come to more than *H* > 0, the app can't tell what they were. It counts the suggestion
  meanwhile (*H* put back, the rest you topping it up, the rows taken largest first) and lists the
  day to check. The amount is shown as resting on payments still to check.

**On its way.** A payment naming another everyday account whose data ends before the payment's date
is money on its way: its amount, sign reversed, is added to the everyday total (it has left one
account and not yet shown in the other).

**The figures.**

- Everyday total = Σ each everyday account's balance at its own latest day (§9) + on its way.
- Spendable = everyday total − Σ *N* over the pots.
- *N* < 0: you've covered that much for the pot; moving it from a set-aside account squares up.
- Held in set-aside accounts = Σ their balances at their latest days (for information).
  For both totals a closed account contributes zero from its closing day onwards, even if its
  last statement was earlier. Earlier points in the chart still include its balance.
- Lowest spendable: the least of the everyday total − *N* on each day with a payment, from the first
  start to the newest latest day (for information: short dips that later money in makes good are
  fine).

**Over time.** Each week from the first start to the newest latest day: the everyday total that day
(an account's balance after its latest day held at that) and *N* to that day (each pot's opening
from its own start, and every part dated on or before the day), spendable being the difference. The
last point is the newest latest day, with today's figures (money on its way included), so the chart
ends where the headline is. The lowest spendable is worked out the same way on each day with a
payment, without money on its way. The chart draws spendable as an area,
set aside as a line from zero and the total dashed, on one axis.

**To check.** Three kinds, each counted as suggested (or by default) until you decide:

1. more sent to set-aside accounts on a day than the pot held (above);
2. a transfer naming a set-aside account whose statements cover the day but show no row of the
   opposite amount within 5 days (unless you decided the row is your own money, nothing to or from
   the pot);
3. a decision whose payment is gone, changed (its amount or account differ from when it was
   decided), no longer in an everyday account from the start, or whose parts add up to more than
   it (only the payment is counted).

**Deciding.** A decision you make on the page (or in a payment's drawer) is kept by transaction id
with its reason and the payment as it was; nothing is written on the payment. "Confirm as
suggested" keeps the suggestion as your decisions. The effect of a decision is shown before you make
it, worked out by the same sum.

**I've checked this** keeps the figures as they are (each pot's set aside, and spendable) with the
time. The page then says how far set aside has moved since your last check (new payments, or a
change to the rules or decisions).

**Start again from here.** For when the past is settled. Every pot started by then starts again,
all together, on the day after the latest day every open everyday account has data for (*D*):
- its opening = what it had set aside at the end of *D* (worked out from the payments to *D* only);
- what each of its limited rules could still pay at the end of *D* is carried in (`carried`);
- its decisions for payments to *D* go (your data's history keeps them), and anything still to
  check to *D* is settled as it was counted (the suggestion).

All pots together, so no payment moves from one pot to another. The figure on the day it is done is
unchanged: payments after *D* count as before.

**No figure** when an account named is not yours or not in pounds, or an everyday account has no
balance at all. Everything else gives a figure, with what to check and the dates beside it.

The app can't know your intentions: a transfer it counts as put back might be savings of your own.
Each payment says why it counts as it does (your decision, a rule, a transfer with a set-aside
account, or a suggestion to check).

## 22. Company books (`shared/company-books.ts`, `shared/ledger.ts`, `shared/uk.ts`)

The records of a company you run, kept here (DATA_FORMAT.md, companies.json `books`, journals.jsonl):
its deadlines, and its general ledger. They are the company's: nothing here joins a personal figure but
your director's loan's movements once its books are kept (below), and only the company's own routes
serve it (DECISIONS 2026-11-26). The rules and their sources are in UK_RULES.md, "Companies".

### Deadlines

`companyDeadlines(company, today)` lists what the company must file and pay, each
`{kind, period, due, status, days, filing?, filedLate?}`. It is pure: the same books and day give the
same list, whatever order the filings were recorded in.

**Months.** A number of months *after* a day ends on the corresponding day of the month that many on;
when the day is the last of its month, or that month has no such day (the 30th into February), on the
last day of that month (`monthsAfter`: CA 2006 s443(2)–(4); for Corporation Tax, HMRC's practice,
CTM01800 and CTM93040). A period of months *beginning with* a day ends the day before the corresponding day, or
on the last day of the month when there is none (`lastDayOfMonths`): 12 months beginning with
15 March 2024 end on 14 March 2025, with 29 February 2024 on 28 February 2025. A period is *longer
than* *n* months when it ends after the last day of *n* months beginning with its start.

**Accounting periods** (`accountingPeriodsOf`), from incorporation up to the one containing today:

1. The reference date *R* is yours, or the last day of the month of the anniversary of incorporation.
2. The first period ends on the first *R* on or after incorporation that makes it longer than 6
   months (s391(5)); each later one ends 12 months after the one before (`monthsAfter(end, 12)`, so
   a February year end follows the month's end into a leap year).
3. A period you set is used as it is; the worked-out period before it ends the day before it starts,
   and the next ones follow on from its end.

**Accounts** at Companies House, for each period *P*:

- due = `monthsAfter(P.end, 9)` (s442(2)(a));
- for the first period, when longer than 12 months: due = max(`monthsAfter(first anniversary, 9)`,
  `monthsAfter(P.end, 3)`) (s442(3)). The first anniversary of 29 February is 28 February.

**Corporation Tax periods** (`ctPeriodsOf`): from the day the company came within the charge
(`withinChargeFrom`: business or income, interest included, CTA 2009 s9; when not given, incorporation,
shown as an assumption; none when dormant for Corporation Tax, `null`), each ends on the earliest of
the last day of 12 months beginning with its start, the end of its period of account (s10(1)(a)–(b)),
and the day before trade started (`tradeStartedOn`, s10(1)(d)); the next begins the day after. A
period you set is used as it is, the worked-out one before it ending the day before. Its period of
account is the accounting period its last day falls in.

- **CT600** due = max(`monthsAfter(AP.end, 12)`, `monthsAfter(PoA.end, 12)`), or for a period of
  account longer than 18 months, `lastDayOfMonths(PoA.start, 30)` in place of the second (FA 1998
  Sch 18 para 14(1)(a)–(c)). Both returns for a 13-month first period are due 12 months after it.
- **Corporation Tax** due = `monthsAfter(AP.end, 9)` + 1 day (TMA 1970 s59D(1)). Done when a
  payment is recorded for the period, or there is nothing to pay: a payment of £0 recorded for it, or
  its CT600 saying so (`taxPayable: 0`); nothing to pay is never late, whenever it was recorded.

**VAT periods** (`vatPeriodsOf`), from registration up to the one containing today (or to
deregistration):

1. The first begins on the registration day and ends on `firstPeriodEnd` when given; otherwise each
   ends at the end of the month (monthly), of the next quarter end of its stagger, or of the 12-month
   year running from its schedule entry (annual).
2. A schedule change ends the period before it the day before it, and deregistration ends the last.
3. A filed return's own dates win: one starting on a period's first day sets where that period ends;
   one with no start does so when it ends within the period.

Each return is due on the last day of the month after the one its period ends in, + 7 days, whatever
day of the week (reg 25(1), and the direction under reg 25A(20)): a period to 10 February by 7 April.
Under annual accounting, the last working day of the second month after the year (reg 50(2)(b)), or
`monthsAfter(end, 1)` for a period shorter than 4 months (GOV.UK's guidance, not reg 50). A working day is a weekday that is not
Good Friday, Easter Monday or the last Monday of May or August (the bank holidays that can end a
month in England and Wales).

**Confirmation statements**: review periods of 12 months, the first beginning with incorporation (or
ending on the next made-up date you give, statements made up before it being settled, each in the
review period counted back a year at a time from it); a statement made up within a review period does
it, and the next begins the day after its made-up date (s853A(5)–(6)). Due = the review period's last
day + 14 days (s853A(1)), even for a statement made up earlier: filed by then, it is not late. With
none recorded, the made-up date is the review period's last day. The list goes on to the first one not
done that is not yet due.

**Matching.** Filings are taken in a fixed order (period end, start, id). A filing does a deadline of
its kind with the same period end (a VAT return as above; a confirmation statement within its review
period), each filing once. One that does none is listed too, done, marked as matching no period
worked out here, so nothing you recorded is hidden.

**Status** on `today`, with *d* = days from today to the due day:

| | |
|---|---|
| done | a filing does it; `filedLate` when it was filed after the due day (nothing to pay, by a £0 payment or the CT600, is never late for the payment) |
| overdue | *d* < 0 |
| due-soon | 0 ≤ *d* ≤ 60 (`DEADLINE_LEAD_DAYS`), and (except for confirmation statements, which can be made up early) after the period ends (`today` > `period.end`) |
| upcoming | *d* > 60, or the period has not ended yet |

Deadlines due before `deadlinesFrom` that are not done are left out. The list is sorted by due day. An
unmatched filing's due day is a guess from its own dates, so it is never marked late.

**Dated rules.** Each rule's figures (9 months, 14 days, 12 months, 7 days…) are rows dated from when
they are in force (`ruleOn` in `shared/uk.ts`), looked up by the date that decides it: the period's
first day for accounts, the review period's end for a confirmation statement, the accounting period's
end for Corporation Tax, the VAT period's end for a return. A period before the first row takes the
first (UK_RULES.md says which earlier rules are not covered).

**Alerts** (`companyDeadlineAlerts`, `GET /api/company-alerts`): each due-soon or overdue deadline,
titled with the company's name, a warning when *d* ≤ 14 (`DEADLINE_WARN_DAYS`), information
otherwise: the thresholds of Self Assessment's alerts (§11). The Overview shows them beside its own
alerts, fetched from that route, never in `GET /api/summary`.

Not worked out: Corporation Tax instalments (large companies), a later filing date from HMRC's notice
(para 14(1)(d)), a shortened period's 3 months from its notice (s442(4)), extensions (s442(5)), PAYE,
and VAT payments on account.

**Tested** (`tests/company-books.test.ts`): HMRC's own tables (CTM01800's due dates, CTM93050's
filing dates), s443's month ends and February, first periods shorter and longer than 12 months, the
6-month rule, overrides, coming within the charge before trading or never (dormant), each stagger,
a period not ending on a month's end, schedule changes, deregistration, annual accounting over a bank
holiday, confirmation statements made up early (and filed within their review period's 14 days) or
anchored, dated rows; and as properties over generated books and filings, that every deadline is due after its
period ends, that what is done does not depend on the filings' order, and that periods follow on
without gaps within the Acts' limits.

### The general ledger (`shared/ledger.ts`, `analytics/ledger.ts`)

What each money movement means to the company, as double-entry postings worked out from records, never
stored: `companyLedger(source, companyId)` gives every posting `{id, date, ledger, amount, source, vat?,
covers?, asset?, memo}` and the ledger's checks. Amounts are **integer pence, debits positive, credits
negative**, inside the company's books (not signed from your point of view); the postings of each
source add up to nothing. Pure: the same records give the same postings, in the same order, with the
same ids (`<source kind>:<source id>:<n>`). Served from `GET /api/companies/:id/ledger?from=&to=` (the
postings in the range, what they add up to by ledger, and every check) and
`GET /api/companies/:id/coding` (the rows to code, the links, journals and book rules).

**The chart** (`LEDGER_CODES`). A small, conventional chart for a UK micro company: each code has a
kind (asset, liability, equity, income, expense), the line of the micro-entity accounts it is shown on
(Small Companies and Groups (Accounts and Directors' Report) Regulations 2008, SI 2008/409, Sch 1 Part
1 Section C, the formats inserted by SI 2013/3008; FRS 105; UK_RULES.md, "The micro-entity formats"),
and how Corporation Tax treats it:

| Codes | Kind | Balance sheet line (debit / credit) or profit and loss line | Corporation Tax |
|---|---|---|---|
| `share-capital-unpaid` | asset | A / A | none |
| `fixed-assets:<class>:cost` (computer, office, furniture, van, motor: cars), `intangible-assets:cost` | asset | B / B | capital |
| `fixed-assets:<class>:depreciation`, `intangible-assets:amortisation`, `investments` | asset | B / B | none |
| `stock`, `debtors:trade`, `debtors:other`, `bank:<account>`, `vat`, `suspense`, `bank-not-imported` | asset (VAT: liability) | C / E | none |
| `prepayments`, `accrued-income` | asset | D / D | none |
| `card:<account>`, `creditors:trade`, `creditors:other`, `net-wages`, `paye`, `corporation-tax`, `directors-loan`, `loans-due-within-year` | liability | C / E | none |
| `loans:<account>` | liability | C / H | none |
| `accruals`, `deferred-income` | liability | D / J | none |
| `provisions` | liability | I / I | none |
| `share-capital`, `share-premium`, `other-reserves`, `retained-earnings`, `dividends` | equity | K / K | none |
| `turnover` | income | A turnover | trading income |
| `interest-receivable` | income | B other income | non-trading income |
| `disposals` (profit or loss on disposal of fixed assets) | income | B other income as a credit, F other charges as a debit | capital (balancing adjustments instead) |
| `cost-of-sales` | expense | C raw materials and consumables | allowable |
| `directors-salaries`, `employer-ni`, `staff-pensions` | expense | D staff costs | allowable |
| `depreciation` | expense | E depreciation | disallowable |
| `software-hosting`, `bank-charges`, `professional-fees`, `companies-house-fees`, `registered-office`, `rent`, `telephone-internet`, `travel`, `advertising`, `insurance`, `office-costs`, `general-expenses` | expense | F other charges | allowable |
| `interest-payable` | expense | F other charges | loan relationship debit (CTA 2009 Part 5) |
| `small-equipment` | expense | F other charges | capital: equipment is capital for tax whatever the accounts say (CTA 2009 s53), so capital allowances (the annual investment allowance) |
| `formation-costs`, `entertainment`, `penalties` (CTA 2009 s1303 for tax penalties; fines by the general rule), `donations` (not a trading expense; qualifying charitable donations relief is separate) | expense | F other charges | disallowable |
| `corporation-tax-charge` | expense | G tax | tax |

A balance sheet code's line depends on its balance's sign where it can go either way: a bank account
overdrawn is a creditor (E), the director's loan a debtor (C) when you owe the company. F and G of the
balance sheet are totals; I holds `provisions`, written in a journal. Each of the company's own accounts posts to a
ledger of its own (`accountLedger`): a card to `card:<id>`, a loan account to `loans:<id>`, any other
to `bank:<id>`. A loan account is due after more than a year (H); the part due within a year of a
period end is moved to `loans-due-within-year` (E) by a journal at that period end (the period's
accounts show it on E). Shares issued and not paid for are a journal at incorporation (Dr
`share-capital-unpaid`, Cr `share-capital`); the payment for them, when it comes, is coded to
`share-capital-unpaid`, which clears it. A payment can be coded only to the codes marked codable; `suspense` and
`bank-not-imported` are the ledger's own clearing codes, never written by you; depreciation,
prepayments, accruals and deferred and accrued income are worked out at each period's end (below),
retained earnings are the periods' profits closed into them (the period's accounts), and the tax charge
is written in a journal: the tax computation (Corporation Tax, below) works it out but posts nothing.

**Coding a payment** (`books`, DATA_FORMAT.md; `codingProblems`, `codingPlace`). A coding is on a
company account's row (not a leg of a transfer between two of the company's own accounts), or on a row
of yours paid for the company with a mark that counts. Its lines (`codingLines`: its ledger as one line
of the whole amount, or its split) each have a gross amount *g* signed like the row, and VAT *v* (signed
like *g*, |*v*| < |*g*|; *v* = 0 for zero rate, exempt, outside the scope and supplied outside the UK; for a reverse charge,
|*v*| ≤ |*g*| is the notional VAT on an amount that does not include it). The VAT helpers: the VAT in a
VAT-inclusive amount is *g* × *r* ÷ (1 + *r*) to the penny, half a penny away from nothing
(`vatInGross`); a reverse charge's is *g* × *r* (`reverseChargeVat`), *r* the rate on the row's day
(`VAT_RATES`, uk.ts).

**What VAT may be claimed** (UK_RULES.md, "VAT rates"):
- VAT goes only on income, expenses and a fixed or intangible asset's cost (`takesVat`), never on
  another balance sheet code (the director's loan, PAYE, share capital, VAT itself on a coding).
- Input VAT on business entertainment and on a car is blocked (Input Tax Order 1992, SI 1992/3222,
  arts 5 and 7; `VAT_BLOCKED`): such a coding takes no VAT, its VAT being part of its cost. A van's is
  not blocked (its own class).
- A reverse charge is the buyer's: never on income (a sale of services to a business abroad is supplied
  outside the UK, `abroad`). Its notional VAT should be the standard rate on what was paid: more than a penny out is a
  check. On the VAT return its net amount belongs in boxes 6 and 7 as well as its VAT in boxes 1 and 4
  (VAT returns, below); import VAT on goods (postponed VAT accounting) is not covered yet.
- **VAT you paid for the company** is the company's to reclaim only on a supply made to it, with a VAT
  invoice addressed to it (VATA 1994 s24(1); VAT Regulations 1995 reg 29(2); VAT Notice 700): a
  coding on a row of yours says so (`invoiceToCompany`), and VAT claimed without it is a check. Under
  cash accounting the claim falls when payment is made (reg 57): you paid the supplier as the company's
  agent on the row's day, the company meeting the full cost (VIT13400), so the VAT posts on that day, as
  the credit to your loan does. A judgment: the cautious alternative is the day the company repays you
  (VAT returns, below).
- **Before registration** (VAT Regulations 1995 reg 111): input tax on goods bought within 4 years
  before registration and still held then, or services within 6 months, is claimed in the first return
  (`claim: "reg111"` on the VAT; a journal line says it too). Such a claim is not "VAT before
  registration"; one out of time (or dated on or after registration) is a check (`reg111Problem`;
  goods are tangible fixed assets' costs, cost of sales, small equipment and stock, the rest services,
  an intangible asset among them, which is a supply of services for VAT). Whether goods were still held is yours to say.
- A journal's VAT line says its side outright (`{treatment, side, claim?}`): never inferred from its
  ledger, so output VAT in a correction (on a disposal, say) is never taken for input VAT.

**Dates.** A source dated before incorporation (a cost you paid for the company before it existed, a
journal) is taken in on the day of incorporation, its own day kept in its memo: until the company
adopts it, a pre-incorporation contract is the promoter's (CA 2006 s51), so the books take it in when
the company comes into being, never in a period before its first. With `books.ledgerFrom` (books taken
over mid-life), nothing dated before it posts but journals marked `opening`: the opening balances stand
for everything before.

**Postings, source by source** (each balances):

| Source (`source.kind`) | Postings |
|---|---|
| A company account's row *t* (`row`) | *t* to its account's own ledger; then, linked to loans of yours: −*t* to `directors-loan`; coded: for each line, −(*g* − *v*) to the line's ledger and −*v* to `vat` (a reverse charge: −*g* to the line's ledger, +*v* to `vat` as output VAT and −*v* to `vat` as input VAT, so it nets to nothing); uncoded, left uncoded by you (`uncoded`, which book rules leave), or coded where it does not fit: −*t* to `suspense`. A row in another currency posts nothing (a check) and is never linked |
| The two legs of a transfer between the company's own accounts (`transfer`, the group's id) | each leg's amount to its own account's ledger (bank −250, card +250); no coding. A leg whose other leg is not there posts as a row, to `suspense` |
| A row of yours *m* paid for the company (`personal`) | *m* to `directors-loan` (a cost you paid, *m* < 0, is a credit: the company owes you more), and its coding's lines as a company row's would be (uncoded: −*m* to `suspense`) |
| A row of yours *m* lent to the company or repaid by it, not linked (`personal`) | *m* to `directors-loan`, −*m* to `bank-not-imported` (the company's bank side is not in its imported accounts) |
| A row of yours lent or repaid, linked (`link`, its row of yours) | nothing of its own (its company rows post it), but the fee *d* its two sides differ by: +*d* to `bank-charges`, −*d* to `directors-loan`, on the company row's day (the latest of them). A link across a period end leaves money in transit (sent before it, arrived after): an `other debtors` accrual by journal at the period end holds it |
| A journal (`journal`, with its `line`) | its lines as written |
| A fixed asset's depreciation for a period (`depreciation`, `<asset id>@<period end>`) | +*c* to `depreciation`, −*c* to its class's depreciation (or amortisation) code, on the period's last day (or the day it left): "At a period's end", below |
| A fixed asset leaving (`disposal`, its asset id) | −cost to its cost code, +depreciation to date to its depreciation code, +the rest (its net book value) to `disposals`, on the day it left |
| What a posting with `covers` carries at a period end (`deferral`, `<posting id>@<period end>`) | +*x* to its own code and −*x* to `prepayments`, `accruals`, `deferred-income` or `accrued-income` on the period's last day, and the reverse the next day |

So a sale of £1,200 with £200 VAT is bank +120000, turnover −100000, VAT −20000; a laptop of £1,440
with £240 VAT capitalised is fixed assets +120000, VAT +24000, bank −144000; a £24 domain you paid for
the company with £4 VAT is software +2000, VAT +400, director's loan −2400.

Each posting carries what the later reports need: its VAT (`{treatment, side, part, claim?}`: on a
coding, input when reclaimed and output when charged, by the line's ledger being income or not; on a
journal, as the line says; the net amount or the tax; a reg 111 claim), the period a cost covers
(`covers`) and the fixed asset it is (`asset`, with `connected` when it was bought from a connected
person: no annual investment allowance, its cost capped, CAA 2001 ss214–218, for the tax slice).

**Links** (`companyLink`, `linkGroupProblem`, `companyLinkProblem`). A company row naming rows of yours
lent to it or repaid by it, and those rows, are one link group (`linkGroups`: rows naming a row of
yours in common are one group). A group fits when one side has one row; each row of yours is a loan
with that company whose mark counts and every company row is that company's, not a transfer leg, coded
to the director's loan or not at all; the two sides go opposite ways, at most 31 days apart
(`LINK_DAYS`); and the fee *d* = −(Σ yours + Σ the company's), in pence, is 0 ≤ *d* ≤ min(£25, max(£1,
3% of |Σ yours|)) (`linkTolerance`): what was sent less what arrived, a fee taken on the way (a card
processor's on money you lent, a bank's on money it repaid), which the company bears as a bank charge, so
your loan moves by your own side. A link you make yourself may carry a larger fee you confirm
(`companyLink.fee`), which must be exactly what the two sides differ by; the app's own links and an
agent's never do. Every company row is in pounds. One that does not fit counts for nothing: its rows post
as not linked, and it is a check.

The app links by itself (`autoLinks`, enrichment) a row of yours marked as a loan and a company row the
same amount the other way, to the penny, at most 4 days apart (`AUTO_LINK_DAYS`), neither linked by you
or a proposal, the company row coded to the director's loan or not at all, where each is the other's
only such row. It works these out again whenever rows are worked out (`setBy: auto`), for a company
whose books are kept here only; yours and an agent's stay, and an empty link of yours ("not linked")
stops it. The Books tab suggests the company
rows within 10 days (`DOUBLE_COUNT_DAYS`) and the fee tolerance for each loan not linked.

**Book rules** (`bookRulePatches`, `ruleCoding`). A company's enabled book rules, by priority then age,
reach its own rows, the rows of yours paid for it, or both; each row in reach that no one coded by hand
or by proposal, not linked and not a transfer leg, takes the coding of the first rule whose words match
it (the matcher of your rules) and whose coding fits it: its ledger; its VAT amount from the treatment
on the row's day (the VAT in it at the standard or reduced rate, a reverse charge's notional VAT, £0
otherwise); its asset; and, with `coversMonths` *n*, `covers` from the row's day to the last day of *n*
months beginning with it. A row a rule coded that none matches now loses its coding. Applied when a rule
is made, changed or removed, and whenever rows are worked out, for a company whose books are kept here
only; a row you or a proposal left uncoded (`uncoded`) is left so.

**A company row that becomes a transfer leg** (linked with another of the company's accounts, by
re-working rows out, a commit or by hand) loses a rule's or a proposal's coding in the same write,
whichever account's re-working found the pair; one you coded is never paired (re-working, the commit's
match and the import's other-leg match leave it out, and linking it by hand is refused until you take
its coding away).

**Checks** (`LedgerCheck`), across the whole ledger: a row not coded (posted to suspense), or left
uncoded by you; a coding that does not fit; a company row in another currency (the books are in pounds,
so it is not posted); a loan of yours with no company row (posted to the bank not imported); a transfer
leg whose other leg is not there; **maybe the same money twice**: a loan of yours not linked and a
company row coded to the director's loan not linked, the other way within 10 days and within a link's
fee of each other (both would move the loan), and a journal line on the director's loan that says what
a marked row of yours says (the same way, within a link's fee, within 10 days); a link or a journal that
does not fit; VAT on a posting before the company registered for VAT (or after it deregistered), but
for a reg 111 claim; a reg 111 claim out of time; a reverse charge whose VAT is not the standard rate on
the amount; VAT you paid claimed without an invoice addressed to the company; **a balance recorded on
your director's loan that the books do not add up to on its day** (recorded, the books' figure, and the
difference: a recorded balance anchors the loan, so it is never passed over in silence); a fixed asset
with no life of its own and no policy for its class; a posting to a fixed asset's cost that does not
say it is one (not on the register, so never depreciated); a fixed asset that left before it was bought,
a credit with `asset`, or a journal line on a depreciation code (the register works depreciation out);
a period said on a code that is not income or an expense (posted as it is); a dividend more than the
profit and loss reserve on the day it was paid (below); and a source whose postings
do not add up, which by construction never happens (it is there to say so if it did).

### Apportioning (`shared/money.ts`, `apportion`)

An amount of integer pence split by integer weights (days, months) with **cumulative rounding**: with
*W*ᵢ the sum of the first *i* weights and *W* of them all,

  partᵢ = round(total × *W*ᵢ ÷ *W*) − round(total × *W*ᵢ₋₁ ÷ *W*),

rounded half away from zero, as `toMinor` rounds (`mulDivRound`: exact in BigInt, so no product loses
precision). The parts add up to the total exactly (the last cumulative figure is the total itself), a
weight of 0 has a part of 0, every part is signed like the total and within a penny of its exact share,
and the split of −total is the split of total negated. 100p over three equal days is 33, 34, 33;
£240.00 over 120 and 245 days is £78.90 and £161.10 (round(24000 × 120 ÷ 365) = 7890). Tested as
properties over generated totals and weights (`tests/property.test.ts`).

### At a period's end (`analytics/ledger.ts`, `periodEnd`; `shared/period-end.ts`)

After every other posting, the ledger works out what belongs to each accounting period
(`accountingPeriodsOf`) up to the one holding its last posting, a cover's last day or a disposal, or a
later day it is given (`until`: today for the Books tab, the end of the latest period offered for the
accounts), so every period shown holds its own. Pure, in integer pence, posted like any other source
(each adds up to nothing).

**The register.** Each debit to a fixed (or intangible) asset's cost code that says it is one
(`asset`) is one asset (`FixedAsset`): its id is its source and line (`row:tx_…`, `row:tx_…:1`,
`personal:tx_…`, `journal:jnl_…:0`), its cost that posting's amount (net of VAT: under cash accounting
the VAT is reclaimed when paid, so it is never part of a reclaimable cost; a car's blocked VAT is),
acquired on its day, with a residual value when given (`asset.residual`, at most its cost: FRS 105 para
12.17's depreciable amount is cost less residual value). Its life is its own `months`, else the
company's policy in force for its class on the day it counts from (`books.policies`; none: a check,
and no depreciation until one takes effect). One brought in on an opening journal dated before
`ledgerFrom` is its carrying amount then, with its remaining life, and counts from `ledgerFrom` (from
the first of the next month when `ledgerFrom` is not a month's first day: the accounts before counted
that month in full); earlier depreciation is not brought in separately (a journal line on a
depreciation code is a check), so the sheet's B is the same and nothing is written down twice. A
disposal before it was bought (or, brought in on an opening journal, before the books' first day) is a
check, and left out.

**A credit to a cost code** says which asset it reduces (`reduces`, the asset's id): a supplier's part
refund, a cost moved off it. It must be on that asset's own cost code, while it is held (from the day it
counts, until it leaves), and no more than its net book value the day before (a check otherwise). The
asset's cost is less from that day (`costOn`). A credit that says none, or a debit that does not say it
is an asset, is a check (`fixed-asset-unmarked`: not on the register, so never written down); a coding
or journal with `asset` on a credit, or `reduces` on a debit, is refused. Moving an asset between
classes is not supported (a disposal would book a loss): reduce one and add the other only for a cost
that was coded to the wrong class before any depreciation.

**Depreciation** (FRS 105 paras 12.17–12.19 and 13.11–13.12: straight line over the useful life,
beginning when available for use, ceasing on derecognition). By whole months: with *m*(*d*) the months
counted from the month it counts from to *d*'s month inclusive (`monthsCounted`, from the date
strings), and to the month it left once it has (that month left out under the company's default
convention, `books.depreciationMonths`: `acquisition`, a full month when bought and none when it leaves;
`both`, a full month in each; `monthsTo`),

  depreciation to *d* = round((cost − residual) × min(*m*(*d*), life) ÷ life)

(`depreciationTo`; half away from zero; never more than the cost less residual, which it reaches at the
end of its life). Each period's charge is depreciation to its last day less depreciation to the day
before its first, posted Dr `depreciation` (P&L line E), Cr `fixed-assets:<class>:depreciation` (or
`intangible-assets:amortisation`), on the period's last day. Rounding is cumulative per asset, so the
charges add up exactly. A laptop of £1,200 (net) bought on 11 August 2024 with a 36-month life, years
to 31 December: 5 months to the first year end, round(120000 × 5 ÷ 36) = 16667; to the second 17
months, 56667, a charge of 40000; then 40000 and 23333; together 120000. A period ending mid-month
counts that month, so the next period, which starts in it, does not count it again.

**A change in estimate** (FRS 105 paras 12.18 and 8.12–8.13: applied from the period of change, never
back). A policy row for a class with `effectiveFrom` is a new life from that day for the assets on that
policy; a reduction of cost is the same kind of change. Each starts a new stretch at *s*, the months
before its day's month: with *D*(*s*) the depreciation to then and *B* = cost then − residual −
*D*(*s*), the rest is spread over what is left of the life, *n* = life − *s*:

  depreciation at *m* months = *D*(*s*) + round(*B* × min(*m* − *s*, *n*) ÷ *n*),

and with nothing left of the life (*n* ≤ 0), *B* is written off in the month of the change. So £3,600
over 36 months from January 2024 has £1,200 written down by December; a policy of 24 months from 1
January 2025 spreads the £2,400 left over the 12 months left, £200 a month, and 2024 is as it was. A
£300 refund on 2 July against £1,200 over 12 months from January: £600 by June, then the £300 left over
the six months left. Residual value applies throughout. A life of an asset's own is fixed; changing it
rewrites its unlocked periods (a locked one refuses it).

**Disposals** (`asset.disposedOn`; FRS 105 paras 12.26–12.27). Depreciation runs to the month it left
(by the convention above), and the charge for that period is posted on the day it left. Then, on that
day: Cr its cost then (after any reductions), Dr its depreciation code with its depreciation to then,
Dr `disposals` with the rest (its net book value). What it fetched is coded to `disposals` on the row it
came in on (output VAT on it as on any sale), so `disposals` holds proceeds less net book value: a
credit is a profit (P&L line B, other income, never turnover), a debit a loss (line F). The laptop above
sold on 15 February 2026 for £300: by default 18 months (to January 2026) is 60000 (charge 3333 for
2026); the disposal posts cost −120000, depreciation +60000, disposals +60000, and the £300 coded to
disposals leaves a loss of £300 (with a full month on both, 19 months: 63333, a loss of £266.67). A part
disposal is not supported: dispose of the whole and bring the rest in again. Impairment (FRS 105
Section 22) is not supported yet.

**Covers** (FRS 105 para 2.24, the accrual basis). A posting to income or an expense with `covers`
(net of VAT: under cash accounting VAT falls when paid) is recognised over its days, inclusive: its part
in each period is `apportion`(amount, days of the cover in each period) (`coverParts`); days before the
books' first day (`ledgerFrom`, else incorporation) count on that day. At the end of each period *k*
from the earlier of the one it was posted in (*q*) and the first it covers, to the period before the
later of *q* and the last it covers, what is due to profit and loss by then less what is posted by then
(`carriedAt`: Σ parts to *k*, less the amount when posted by *k*'s end) is posted to its own code, the
opposite to the balance sheet, on *k*'s last day, and reversed the next day:

| Case | Balance sheet code | Example (years to 31 December) |
|---|---|---|
| A cost paid ahead (paid by *k*'s end, covering later periods) | `prepayments` (D) | £288 with £48 VAT paid 3 September 2024 for a year from that day: 120 days of 365 in 2024, so 2024 bears £78.90 and at 31 December £161.10 is carried: software −16110, prepayments +16110, reversed on 1 January, when 2025 bears it |
| A cost paid after the period it covers, not billed by *k*'s end | `accruals` (J) | £360 paid 20 February 2025 for October to December 2024: at 31 December 2024 professional fees +36000, accruals −36000; reversed on 1 January 2025, so the payment in 2025 nets to nothing there |
| A cost paid after the period it covers, billed by *k*'s end (`invoicedOn` ≤ *k*'s end) | `creditors:trade` (E) | the same £360 with a bill dated 31 December 2024: trade creditors −36000 at the year end, not an accrual |
| Income received ahead | `deferred-income` (J) | £1,200 received 1 December 2024 for a year: 31 days of 365 (£101.92) is 2024's turnover, £1,098.08 deferred at 31 December |
| Income received after the period it is for, not invoiced by *k*'s end | `accrued-income` (D) | £620 received 15 January 2025 for December 2024: turnover −62000 and accrued income +62000 at 31 December 2024 |
| Income received after the period it is for, invoiced by *k*'s end | `debtors:trade` (C) | the same £620 invoiced on 20 December 2024: trade debtors +62000 |

So every period's profit and loss holds exactly its part, the parts add up to the posting, and at each
period end the balance sheet carries exactly what is posted and not yet due (or due and not yet
posted). The trade creditor or debtor is the net amount: under cash accounting the VAT on a bill or
invoice not yet paid is not accounted for until it is, and is left out as immaterial for a
micro-entity. A cover on a balance sheet code says nothing (a check). An accrual already in an opening
journal is released by a journal when paid (the payment's own `covers` would fall before the books'
first day and count on it).

**Invoices** (`invoicedOn` with no `covers`). A sale or a cost on income or an expense, invoiced in one
period and paid in a later one, belongs to the period of its invoice. At each period's end from the
invoice's to the one before the payment's, the whole posting goes to its own code, and the opposite to
`debtors:trade` (output) or `creditors:trade` (input), reversed the next day. Its VAT posting goes with it,
so the debtor or creditor is the amount with VAT. A journal is written on its own day and is left as it
is, and an asset counts from the day it is paid for.

**Dividends** (CA 2006 s830: only out of profits available for distribution, accumulated realised
profits less accumulated realised losses). Each dividend is checked against the profit and loss reserve
on the day it is paid, the dividend taken off: retained earnings, every income and expense posting and
the dividends to that day. That is the practical test from the books: interim figures, without the
period's own depreciation and accruals (posted at its end), unrealised profits not told apart, and the
interim accounts a dividend should be justified by (ss836–838) not drawn up. One that takes the reserve below
nothing is a check, with what was available before it. A dividend recorded as declared is measured on the
day it was declared, by the same reserve (`reservesOn`; "Dividends declared", below).

### The period's accounts (`analytics/period-accounts.ts`, `periodAccounts`)

`GET /api/companies/:id/accounts?period=<last day>` (absent: the latest period ended, else the
current one) serves one accounting period's accounts, worked out from the ledger, never stored. The
periods offered are those ending on or after the books' first day, up to the one containing today,
newest first; one not yet ended is shown as at its end from what is recorded so far.

With *B*(code, *d*) the sum of its postings to *d* (pence, debit positive), *S* the period's first day
and *E* its last:

- **Profit and loss** (micro-entity lines A–H): each income and expense code's movement *B*(*E*) −
  *B*(*S* − 1), on its line (one that can be either, `disposals`, on B as a credit and F as a debit),
  shown as its part of the profit (income positive, charges negative), the codes beneath, in the order
  A–F, profit before tax (A to F), G, H (A to G). G holds only a Corporation Tax charge written in a
  journal: the computation (Corporation Tax, below) works the tax out but posts nothing.
- **Retained earnings.** Each period's profit and loss and its dividends close into retained earnings
  at its end, so the opening reserve is −(retained earnings + every income, expense and dividend
  posting before *S*), with retained earnings written in the period by an opening journal; the closing
  reserve = opening + profit − dividends + any other movement on retained earnings in the period (a
  journal).
- **Trial balance** at *E*: balance sheet codes to date, income, expense and dividend codes for the
  period, retained earnings as at *S* with its movements. Debits equal credits (a check if not: never,
  by construction).
- **Balance sheet** (format 1): each balance sheet code but capital and reserves with a balance at *E*,
  on the line its sign gives (`sheet.debit` or `sheet.credit`), A–D shown as debit balances and E, H, I,
  J as credit balances (a code's depreciation reduces B; accruals with a debit balance sit in D;
  `provisions` on I). B is shown in its sub-lines (intangible assets, tangible assets, investments) and
  C in its (stocks, debtors, cash at bank and in hand: the company's own accounts with a debit balance).
  Exactly: F = C + D − E, G = A + B + F, K = G − H − I − J. Capital and reserves = called-up share
  capital (−*B*(`share-capital`)) + share premium + other reserves + the closing reserve; K equals it to
  the penny (a check if not).
- **Whole pounds.** Companies House takes the micro-entity accounts in whole pounds, and a total on
  the accounts is the total of what they show (WebFiling's micro-entity help lists net current assets
  and total net assets with what they are made of, and has no line for G; it takes a breakdown of fixed
  assets, current assets and capital and reserves without asking for one). So: each sub-line of B and C is
  rounded to the nearest pound, half away from zero (`roundToPounds`), and B and C are the sums of the
  rounded sub-lines; A, D, E, H, I and J are each rounded; F, G and K are worked out from the rounded
  lines, never rounded themselves; called-up share capital, share premium and other reserves are each
  rounded, and the profit and loss reserve is K less them, so capital and reserves is K (putting the
  rounding difference in the reserve, as is usual). With C £48,210.40, D £312.45 and E £6,105.30, F files
  as 48,210 + 312 − 6,105 = 42,417, though the exact F (£42,417.55) would round to 42,418: a total is
  never the rounding of its exact figure. Both exact and whole-pound figures are shown. The accounts
  must state that they are rounded to the nearest pound (FRS 105 para 3.13(d)): the filing sheet prints
  it (below, "Filing the accounts").
- **Comparatives** (FRS 105 paras 3.7 and 3.10; WebFiling asks for them unless there is no period
  before): from a company's second period on, the period before is shown beside each line. Its balance
  sheet lines are as filed, where its accounts are recorded with lines (a line left blank as worked out),
  else as these books work them out at its end (for a period before the books start, its opening
  balances); its profit and loss only when the books reach its first day. The sub-lines of B and C
  before are given where the line is worked out (a filing records lines A–K, not their sub-lines), a
  sub-line held before and not now shown at nothing now. **Not known is not nothing**: when the books hold
  no balance sheet for the period before, `sheet` is `unknown` and a line not filed is left blank. They
  hold one when they reach its last day (`ledgerFrom`, else incorporation, on or before it) or have
  opening journals, and no opening journal is dated after it. A prior-period adjustment made in the
  period restates them ("Prior-period adjustments", below).
- **The register** at *E*: each asset acquired by *E* that had not left before *S*: its cost at *E*
  (after reductions), depreciation to *S* − 1, the period's charge, depreciation to *E* (to the day it
  left), net book value (0 once it has left), its lives, residual value and reductions.
- **The director's loan** over the period: its postings to `directors-loan` before *S* (opening) and
  to *E* (closing), and each movement in between by source (`ledgerDirectorLoanMovements`), in your sign
  (owed to you positive), with the books' sign (debit positive) beside it.
- **Bank reconciliation**: each of the company's own accounts' ledger balance at *E* against a statement
  balance that settles *E* (`BalanceEngine.statementFor`): one on *E* itself, or the first after it when
  the balance before *E*, carried by the rows recorded, comes to it (no gap between). Screenshots,
  balances seen mid-day and approximate figures never count. With one: reconciled when the engine's
  balance on *E* equals the books to the penny, else differs (a block). With none: unverified, a block
  when the account moved in the period or holds a balance (an accountant agrees a statement's closing
  balance to the trial balance; recording the statement balance on the account's page clears it), or
  dormant (nothing moved, nothing held: said, not a block). An account not in pounds is a block.
- **Ready** when the period has ended and nothing stops it: no ledger check dated on or before *E* (or
  undated: every row coded, nothing in suspense, links and journals fit, double counts resolved, no
  dividend beyond the reserve…), no balance on `suspense` or `bank-not-imported` at *E*, the trial
  balance and sheet balance, each account reconciled or dormant, and no drift. The tab says which
  accounts were reconciled to a statement, and which were not.

### Locking (`books.lockedThrough`, `lockedPostingsKey`)

When a period's accounts are recorded as filed (`accounts`, by the owner or an applied proposal), the
books are locked through its last day (`lockAfterFiling`: never earlier than they were). A lock keeps
every posting dated on or before it, added up by day, ledger and source: a write that would change them
is refused, whichever path it takes (the store's `updateTransactions`, `putJournal`, `deleteJournal`
and `updateCompany`; a proposal's change, before anything is written): a coding, a link, a mark on a row
of yours, a journal, an asset's fields, a policy taking effect within it, a cover reaching back into it.
Enrichment, book rules and automatic links leave rows dated within it as they are (`locked: 'skip'`),
and leave a company's rows out whole when something else of theirs would still move it (a link to a row
of yours within it). Rows imported later are facts and are written; whatever they would move is the
drift check's to say. The owner moves the lock in the company's Settings, with a warning: moving it
earlier opens filed periods, and is for a filing that was itself wrong; a proposal never moves it.

The drift check stays as the backstop: when the period has an `accounts` filing with lines, each line
filed is compared with the whole-pound line worked out now, and any difference names the lines. A
correction after filing goes through a journal in a later period: an ordinary one, or for a material error
a prior-period adjustment (below). Revising defective accounts already delivered (CA 2006 s454) is not
supported here.

### Prior-period adjustments (`journal.priorPeriodAdjustment`; `presentedPostings`)

A material error in an earlier period is corrected by restating the comparatives and the opening
reserves, with a note (FRS 105 paras 8.16–8.17). It is a journal dated in the period the error was found,
naming the period it corrects (`forPeriodId`, its last day) and why (`reason`).

- **In the ledger** it posts on its own day, each posting saying the period it corrects (`adjusts`). So
  nothing posted by the end of a filed period changes, and the lock holds.
- **In accounts drawn up to *E*** (`presentedPostings`), each adjustment dated on or before *E* counts on
  the last day of the period it corrects. It is in the closing balance sheet and in no line of this
  period's profit and loss. One dated after *E* stays where it is, so a period's own accounts never
  change for an error found later.
- **Opening reserves**: with *R* the opening reserve as presented and *a* = −Σ of the adjustments' lines
  on income, expenses, dividends and retained earnings: as first stated = *R* − *a*, as restated = *R*.
- **Comparatives**: a line of the period before = its figure as first stated (as filed, else as the books
  gave it at that period's end) + (as presented now − as presented then), in whole pounds. Its profit
  is restated only when the adjustment corrects that very period; one for an earlier period moves its
  balance sheet alone. The view is marked `restated`, with the figures before (`before`).
- **The note** gives each reason, period and effect, and the three figures of the opening reserve. The
  filing sheet and the iXBRL file carry it.
- **Refused** (`priorPeriodProblem`), or a check when a hand edit left it: one for its own period, or for
  no period of the company's; an opening balance; a line with `covers`, `asset` or `reduces`.
- **Corporation Tax** leaves it out of the computation of the period it is made in, and says on both
  periods what to look at: the return of the period corrected may need amending. No tax is moved.

Example: £3,700 of profit filed for 2024, with reserves of £8,700. A bill of £450 left out is found in
April 2025 (Dr professional fees, Cr trade creditors). The 2025 accounts show 2024's profit as £3,250 and
its net assets as £8,250, restated; opening reserves £8,700.00 less £450.00, £8,250.00; and 2025's own
profit unchanged.

**Tested** (`tests/prior-period.test.ts`): this example; an adjustment for the period before last, one
that moves no reserve, and one written to retained earnings; a filed and locked period untouched, and
restated beside the next from the figures as filed; the year after; the filing sheet, the file and
Corporation Tax; the refusals; and as a property over generated adjustments, that this period's profit
and every filed period stay, the sheet balances, and original + adjustments = restated.

### Filing the accounts (`analytics/accounts-filing.ts`, `companyFiling`; `shared/accounts-filing.ts`)

`GET /api/companies/:id/filing?period=<last day>` (the periods and default of the period's accounts)
serves one period's micro-entity accounts as the company files them at Companies House, worked out from
the period's accounts and what you confirm (`books.employees`, `books.accountsNotes`), never stored;
`format=csv` and `format=json` export the figures, each ending with the "check everything yourself"
disclaimer (`FILING_DISCLAIMER`): the balance sheet in whole pounds, the notes' amounts in pounds and
pence (the books' pence converted), as the JSON says. Nothing is sent to Companies House: you file by
hand. The rules and their sources are in UK_RULES.md, "Filing the accounts".

**The sheet.** In the order and words of Companies House's micro-entity form (its WebFiling help, which
gives the order and names of the balance sheet's headings; the format's own words for G, which the help
does not list), whole pounds, with the period before beside each (as filed or worked out: "The period's
accounts", above): A called up share capital not paid; the sub-lines of B (intangible assets, tangible
assets, investments) and B, total fixed assets; the sub-lines of C (stocks, debtors, investments, nil as
the chart holds none, cash at bank and in hand) and C, total current assets; D; E; F net current assets
(liabilities); G total assets less current liabilities; H; I; J; K total net assets (liabilities); then
capital and reserves: called up share capital, share premium account, revaluation reserve (nil: FRS 105
measures at cost), other reserves, profit and loss account and shareholders' funds (= K). Every figure is
the period's accounts' whole-pound figure (so F = C + D − E, G = A + B + F and K = G − H − I − J of the
rounded lines, and the capital items add up to K), each line traced to the codes and exact balances it
comes from. `lines` is A–K as a filing records them. With it: the rounding statement ("The figures in
these accounts are rounded to the nearest pound.", FRS 105 para 3.13(d)); and the accounting policies in
words from the books (basis of preparation under FRS 105, pounds rounded, turnover net of VAT when
registered, the accrual basis when the period carries prepayments or accruals, and for each class on the
register its policy's life in force at the period's end, a change in it during the period dated with the
life before it (the latest earlier policy for the class), an asset's own life, residual value and the
month convention): optional for a micro-entity (FRS 105 para 6.1), so offered, never put in.

**The particulars** (CA 2006 s396(A1); FRS 105 para 3.13A): the company's name and number (its number
the company's own, `Company.number`); where it is registered, its kind of company and that it is not
being wound up, as you confirm them (`particulars`; one being wound up is not covered); and its registered
office, given with the approval, or when the filing is recorded and then kept on it (`registeredOffice`).

**The statements**, above the director's signature (CA 2006 ss414(3), 475(4)), in Companies House's
words ("Preparing and filing Companies House accounts", §§9.4 and 11.1), "year" made "period" for a
period that is not a year (`isYear`: its last day is the last of 12 months beginning with its first, or
it is 52 or 53 weeks, 364 or 371 days, as CA 2006 s390(2)–(3) allows), the day written in full:

1. For the year ending 31 December 2025 the company was entitled to exemption from audit under section
   477 of the Companies Act 2006 relating to small companies. (ss475(2), 477)
2. The members have not required the company to obtain an audit of its accounts for the year in question
   in accordance with section 476. (s475(3)(a))
3. The directors acknowledge their responsibilities for complying with the requirements of the Act with
   respect to accounting records and the preparation of accounts. (s475(3)(b))
4. The accounts have been prepared in accordance with the micro-entity provisions and have been delivered
   in accordance with the provisions applicable to companies subject to the small companies regime.
   (ss414(3)(a), 444(5))

A micro-entity need not also say its profit and loss account is not delivered (s444(5C)). Then "Approved
by the board of directors on [day] and signed on its behalf by [name], Director." (ss414(1)–(2), 444(6):
the copy delivered names the director who signed). The day and the name are the filing's once it is
recorded; before, they are the approval you gave for the period (`approvalDate`, `signingDirector`), which
the file below needs.

**Dormant and trading** (`tradingOf`), as the books show. Dormant (CA 2006 s1169): every source posting in
the period is a registrar's fee (`companies-house-fees`), or the subscribers' shares in the period of
incorporation, each beside where its money came from (an account or your loan). Then the first statement
claims section 480 "relating to dormant companies". Trading: `tradeStartedOn` has come by the period's end,
or there is a posting to `turnover` by then; else never traded. That a company has stopped trading is not
something the books can tell. Both are put to you to check.

**The notes** a micro-entity gives, at the foot of the balance sheet (FRS 105 para 6.2; CA 2006 s472(1A)
for the last two):

- **Average number of employees** (s411(1)): yours (`books.employees`), never worked out. The months of a
  year (`monthsOfYear`) begin on its first day, each the day after the last ends (`lastDayOfMonths`), the
  last cut at its end: 12 for a calendar year, 13 for 2 May 2023 to 31 May 2024. A hint, never stored: when
  it runs a PAYE scheme in the period (`books.paye`) or posts staff costs (line D: directors' salaries,
  employer's NI, staff pensions), the months with staff costs *p* of the year's *m*, and *p* ÷ *m* (to two
  places) as what one person employed in those months alone would average.
- **Advances and credits to directors, and guarantees on their behalf** (s413). From the director's loan
  over the period (its opening and movements, your sign: positive when the company owes you;
  `directorAdvances`), day by day, the day's movements together, with *b* the balance and owed(*b*) =
  max(0, −*b*), what the director owes the company: opening = owed(opening), advanced = Σ max(0,
  owed(after) − owed(before)), repaid = Σ max(0, owed(before) − owed(after)), closing, the most owed on
  any day, and whether anything was owed at any time (an advance subsisting in the year, s413(7)). A
  credit balance is money the director lent: never an advance, so a loan in credit throughout gives
  "None", said with why; a day taking it from £1,000 owed to the director to £1,500 owed by them advances
  £1,500. With an advance, you give its interest rate and main conditions and any amounts written off or
  waived (`advances`, s413(3)(b)–(c), (e)–(f)); its amount and what was repaid are the books' (s413(3)(a),
  (d)). What the books do not hold (another director's loan, a credit, a guarantee of a director's
  borrowing: s413(1)(b), (4)) is yours (`directors`: none, or what and its total).
- **Financial commitments, guarantees and contingencies** not in the balance sheet, and their total (SI
  2008/409 reg 5A, Sch 1 para 57): yours (`commitments`).

With a period before, the notes give its average employees and its commitments as you confirmed them for
it beside this period's (FRS 105 paras 3.7, 3.10): "not given" or "not recorded here" where there are none.
- **Arrangements not reflected in the balance sheet** (s410A; FRS 105 para 6A.1): yours
  (`offBalanceSheet`).

**The profit and loss account in whole pounds** (`wholeProfit`), for the iXBRL file: each line A–G rounded
to the nearest pound (`roundToPounds`) and the profit H their sum, never the rounding of its exact figure.

**Eligibility** (CA 2006 ss382, 384A–384B; `qualification`). By the period's first day, the limits of
`COMPANY_SIZE_RULES` (`companySizeRulesFor`), applied to every earlier year too (SI 2024/1303 reg 3). A
year meets the conditions when two or more of these are within the limits (`sizeTest`): turnover (line A
of its profit and loss, pence, known when the books hold the whole year) against the limit, pro-rated for
a year that is not a year (`isYear`, above) as limit × its days ÷ the days of the 12 months beginning with its first day
(`turnoverLimit`: a judgment, as the Act says only "proportionately adjusted"; 181 days from 1 January
2025 take £495,890.41 of £1 million); the balance sheet total, A + B + C + D in whole pounds as shown
(its filed lines where its accounts are recorded with lines, a line not given as nil; else as the books
give them; unknown before the books with no lines filed); the average number employed (yours, for the
years before too: the sheet offers the three years before to give them). Known when two are within or two
are over. Then, with the years from incorporation, oldest first:

- the first financial year qualifies as it meets the conditions (s384A(1));
- a later year *k*, meeting them or not as the year before did, qualifies as it meets them; differing,
  it qualifies as year *k* − 1 did (s384A(2)–(3): a change counts only in two consecutive years). So it
  qualifies as the latest two consecutive years that agree, else as its first;
- where the years given cannot say how it qualified the year before, what you say of it
  (`previousQualified`) is used: it decides the year when the year before's test differs from this one's
  or is not known (when not known, only if this year agrees with it). It is asked for, and used, only while
  the books cannot work the year before out: once they can (its employees given, say), they decide, and
  the answer stays stored, unused.

The small companies regime (s382, the same rules at the small limits) is worked out beside it; within
the micro-entity limits is within the small ones, so a company that qualifies as a micro-entity is taken
to qualify as small where the small test alone cannot tell. You confirm none of the exclusions applied
at any time in the period (`notExcluded`: ss384, 384A(8), 384B, 476, 478 (a special register body or
employers' association, s478(c)), 479(1) (a group company, unless its group is small and never
ineligible in the year); listed on the sheet). Years beginning before the first row of
`COMPANY_SIZE_RULES` (1 January 2016) are not covered.

**Ready to file** when every item holds: the period has ended; its accounts are ready ("The period's
accounts"); the average number employed is given; the notes are confirmed (arrangements, commitments and
directors each none or said, and with an advance its interest and conditions); its number is known; its
particulars are confirmed; and it qualifies as a micro-entity and as small, none of the exclusions
applying as you confirmed. **Recording the filing** (`POST /api/companies/:id/accounts/filed`,
`{periodEnd, filedOn, reference?, approvedOn, approvedBy, registeredOffice, lines}`), yours alone, once
you have submitted: refused unless the sheet is ready, the lines you saw are those the books give now, and
the filing is not in the future; it records an `accounts` filing with lines A–K as worked out, the
approval, registered office and reference, and locks the books through the period's end ("Locking").
Never automatic. However an accounts filing is recorded (by hand, from the sheet, by an agent's
proposal), its approval is given whole (day and director together), on or after the balance sheet date
and not after the filing (`booksProblems`).

**The book value of your shares** (yours; FORMULAS.md §9, "Shares in a company"). Offered at a period's
end that has ended and whose accounts are ready or filed, when your shares are of one class, with the
shares it has issued given (one figure across your holdings), and an account carries them: with *K* its
net assets in whole pounds (as filed, else as the books give them), *s* your shares and *S* its shares,
value = round(*K* × *s* ÷ *S*) to the penny when *K* > 0, else £0 (shares are never valued below
nothing; the net liabilities are said in the note). *S* must be the issued shares of your class: you
confirm it has issued that class only, every share ranking alike for capital (`oneClass`), or it is
refused. What it leaves out is said on the sheet and in the note: with *K* < 0 and a director's loan it
owes you of *L*, your estate counts *L* in full beside the shares at nothing, so it may overstate by up to
min(|*K*|, *L*); and share capital not paid (line A) is owed to it by its shareholders, you among them, and
is in *K* already. Recorded only on your click (`POST /api/companies/:id/accounts/book-value`,
`{periodEnd, oneClass: true}`), one per day: a `net-assets` valuation (`netAssets` = *K*) and a balance
of the account on the period's last day. Only a balance the request itself added is taken away if the
valuation is then not kept (by what the store says it added, so one another request wrote meanwhile
stays). Company data alone changes nothing of yours: the
filing route is a read (tests/company-scope.test.ts lists it with the company's routes).

**Tested** (`tests/accounts-filing.test.ts`): the limits by date (6 April 2025) and coverage, the turnover
limit pro-rated by days with a leap year, a year of 52 or 53 weeks, two of three with unknowns, the
first-year and two-year rules against a reference as a property over generated years, your answer for an
unknown year used only while the books cannot decide it, the approval checked on every path, a life
changed in the period, the exclusions, the notes' comparatives, one class and the caveats of a book
value, a rollback that keeps another request's balance, the advances of
a loan in credit, crossing into debit, owed at the start and repaid on a day of two movements, the
statements' words for a year and a period, the months of a year, the sheet's order, totals and
traces from books, its readiness, the book value never below nothing, and through the app: notes kept
when the books are set up again and refused to an agent, the exports ending with the disclaimer, a
filing recorded only when ready, as the books give it, once, with the lock, and a book value recorded
once on request.

### The iXBRL file (`shared/ixbrl.ts`, `renderIxbrl`; `ixbrlReadiness`, `accountsIxbrl`)

`GET /api/company-books/:companyId/accounts/:periodId/ixbrl` (`:periodId` a period's last day) gives the
filing sheet above as one Inline XBRL 1.1 file, `accounts-<company>-<period end>.xhtml`; with
`?profitAndLoss=1` it holds the profit and loss account too, for HMRC beside a CT600. It is worked out each
time, never stored, and sent nowhere. The rules are in UK_RULES.md, "The iXBRL file".

- **No figure of its own.** Every number is the filing sheet's, in whole pounds, with the period before
  beside it. `core:Creditors` is E and H by its due-date dimension. A cost is tagged as what it cost (the
  sheet's figure turned round), the profit as it is.
- **Signs**: digits are written without a sign, a negative fact has `sign="-"`, and a reader sees brackets.
  `decimals="0"`, but the average number of employees has the places it was given with.
- **Contexts and units** are written only when a fact uses them, once each: the period and its last day,
  this one's and the one before's, with a dimension's member where a tag needs one.
- **Taxonomy** (`taxonomyFor`): the row of `FRC_TAXONOMIES` for the period's last day.
- **The company**: its legal form (`LegalFormEntity`, by the member for a company limited by shares or by
  guarantee, from its particulars) and, when given, what it did (`DescriptionPrincipalActivities`).
- **Text** is escaped, and characters XML 1.0 does not allow are left out. The same accounts give the same
  bytes: no clock is read.
- **Ready** (`GET …/ixbrl/readiness`) when every item of "Ready to file" holds (once the accounts are
  recorded as filed, what was confirmed then stands) and there are: a company number of Companies House's
  form; the day of approval, on or after the balance sheet date and not in the future; the director who
  signs; the registered office; a balance sheet that adds up in whole pounds: F = C + D − E,
  G = A + B + F, K = G − H − I − J and K = capital and reserves; and, when there is a period before, every
  line of its balance sheet (`comparative`: a figure not known is never tagged as 0). Otherwise the file is
  refused (422), each thing missing said in `blockers`. `warnings` are what to look at that stops nothing.
- **For HMRC** (`?profitAndLoss=1`), also: the period before's profit and loss account, which the books
  must reach (`comparative-profit`), and what the company did (`principal-activities`). The readiness gives
  these apart (`profitAndLoss`), and among its `blockers` when asked with `?profitAndLoss=1`.
- **The approval** is set with `PUT …/accounts/:periodId/approval` (`{approvalDate?, signingDirector?,
  registeredOffice?, principalActivities?}`, each `null` to take it away), yours alone.

**Tested** (`tests/ixbrl.test.ts`): two golden files, byte for byte; well-formed XHTML; each context and
unit defined once and used; every mandatory fact and each statement's phrases; signs, costs and
comparatives; the legal form and principal activities; a first period, a restated one, a dormant one, a
period before that is not known; escaping, as a property over any text; as a
property, that any sheet that adds up is tagged with exactly its figures; the suite by day; each blocker;
and through the app, before and after the approval.

### Dividends declared (`analytics/director-pack.ts`)

`GET /api/company-books/:companyId/dividends` lists the dividends a company recorded as declared
(`books.dividends`). A record posts nothing: its payment, or a journal crediting the director's loan, does.

- **Adds up** (`dividendProblems`), or it is refused: the shareholders' amounts are the total and their
  shares the shares held; each amount is shares × rate to within a penny; it is not declared before
  incorporation, nor paid before it is declared; and any rows it names are the company's own.
- **What paid it** (`paidBy`): the rows and journals it names (`transactionIds`, `journalIds`), and only
  they. For one that names none, among the payments to `dividends` from 7 days before the day it was
  declared that no other dividend has, whichever is complete first of: one of its total; one of each
  shareholder's amount; and, within 92 days and among the first 12, payments that add up to it in only one
  way. Dividends are taken in the order they were declared. Two that name the same row or journal are
  refused (`booksProblems`).
- **Corporation Tax not posted** (`taxNotPosted`): Σ over the CT periods to a day of the tax each bears −
  every `corporation-tax-charge` posted by then, never below nothing. A period's tax is its CT600's
  `taxPayable` when it had ended and one is recorded, else `payable` of its computation from what was
  posted by that day, a running period's profits so far among them. It is an estimate until the charge is
  posted, and says so. It is **not known**, and nothing is made up, when the computation leaves income
  untaxed or something out (`unsure`: a trade with no start day, a car, a chargeable gain…), when the
  books start within the period, or when a company said to be dormant has income. A charge posted on a day
  of that period settles it.
- **Reserves on the day it was declared** (`dividendReserves`; CA 2006 ss830, 836), in pence: *reserve* =
  the profit and loss reserve that day (`reservesOn`) + payments by then for this dividend and any
  later declarations on the same day (ordered by id). Earlier declarations still count in full;
  available = *reserve* − *committed* (the dividends declared before it and not yet paid by then) −
  Corporation Tax not posted; after it = available − its total. It is `sufficient` when that is not below
  nothing **and** the tax is known. Otherwise the record is kept with a warning, and its papers carry it.
  These are interim figures, as "Dividends" under "At a period's end" says.
- **Payments that match no dividend** may be one that looks unpaid, taken off twice: up to min(those
  payments by then, *committed* + what is unpaid of this one). It is said (`unmatched`, `notes`), asking for
  the rows to be named; where it is what makes the dividend look too large, the warning says the books
  cannot tell, not that it is unlawful.
- **`availableToday`** (pence) = the reserve today − every dividend declared by today and not paid −
  Corporation Tax not posted; `today` gives each part.

  Example: £10,000 of profit in 2025, no tax posted, and a £3,000 dividend paid as £2,250 and £750.
  Reserve £7,000, nothing unpaid, tax £1,900: £5,100 is available. A £10,000 dividend at the start would
  have been £1,900 more than there was.
- **Papers**: a voucher for each shareholder (`…/:dividendId/voucher`) and the board's minutes
  (`…/:dividendId/minutes`), as JSON, `?format=html` to print or `?format=text` (where whatever was typed
  is kept on one line). The minutes say the board was satisfied of the profits only when the dividend is
  `sufficient`, naming any tax estimated; otherwise they leave it for the board to settle. An interim dividend is resolved to be paid, a final one recommended to the members. Each ends
  with `DIVIDEND_DISCLAIMER`.

### Salary and dividends (`salaryDividendModel`)

`POST /api/company-books/:companyId/salary-dividend-model` is arithmetic on the figures in its body and
nothing else: a pure function given no store, company or account, and a field it does not know is
refused. So no record of yours or the company's can reach it. It is labelled "arithmetic on your inputs,
not tax advice". Rates are the tax year's (UK_RULES.md, "Dividends and a director's salary"); 2024/25 to
2027/28 are covered. With *P* the profit before salary, *S* the salary and *N* the employer's pension:

| Step | |
|---|---|
| Employer's NI *E* | (*S* − secondary threshold) × rate, to the nearest penny, a halfpenny or less left out |
| Employment Allowance *A* | min(*E*, the year's allowance) when you say it can be claimed, else 0 |
| Taxable profit | *P* − *S* − (*E* − *A*) − *N* (below nothing: a loss, said) |
| Corporation Tax | on it in whole pounds, the pence left out, for the year from 1 April, with marginal relief and associated companies ("Corporation Tax", below) |
| Dividend *D* | what you ask for, at most taxable profit less Corporation Tax; all of it when you do not say |
| Your NI | over the year: 8% from £12,570 to £50,270, 2% above, rounded as the employer's |
| Income tax | `computeTax` with *S*, *D* and your other income, less `computeTax` with your other income alone |
| Student loan | the same difference, with *S* and your other income as earned income and *D* as unearned (§20); a repayment, not a tax |
| Total tax | Corporation Tax + (*E* − *A*) + your NI + income tax |
| Take-home | *S* + *D* − your NI − income tax − student loan |
| Effective rate | total tax ÷ *P*, per cent to two places (0 when *P* is 0) |

For a Scottish taxpayer in a year whose bands are not set yet (after `SCOTTISH_BANDS_THROUGH`), the last
bands set are used, and the assumptions say so.

So *P* = take-home + total tax + student loan + *N* + what is left in the company. Beside your salary it
shows none, the secondary threshold and the personal allowance, lowest first.

Example, 2026/27: £50,000 of profit, a salary of £12,570 and the rest as a dividend. Employer's NI is
£7,570 × 15% = £1,135.50. Taxable profit £36,294.50 bears 19% on £36,294, £6,895.86, leaving a dividend of
£29,398.64. The first £500 bears nothing, and £28,898.64 at 10.75% is £3,106.60. Total tax £11,137.96
(22.28%); take-home £38,862.04.

**Tested** (`tests/director-pack.test.ts`): reserves on the day and in order, what paid each dividend, the
papers, records refused; one payment for each shareholder, parts, payments before the day, payments that
cannot be told, and as a property that however a dividend is split what is left is the reserve; tax
estimated, filed, posted and not known; the rates by year; the example, a higher salary with marginal relief, the
allowance, the rounding, other income, a student loan, a loss, a year not covered; and as a property,
that every pound of profit is accounted for as above.

### VAT returns (`analytics/vat-return.ts`, `companyVat`)

`GET /api/companies/:id/vat?period=<last day>` (absent: the return to file next, else the last one)
serves a company's VAT returns, worked out from its ledger, never stored; `&format=csv` gives one
return's nine boxes, ending with the "check everything yourself" disclaimer (`shared/disclaimers.ts`).
Nothing is sent to HMRC: the owner files through Making Tax Digital software and records the filing
here. The rules and their sources are in UK_RULES.md, "VAT returns" and "VAT schemes".

**Schemes** (`vatSchemeOn`): `cash`, `standard` or `flat-rate`, from registration (`vat.scheme`) and from
each later day of `vat.schemeHistory`, the latest row on or before a day being the one in force. A return
is worked out by its own period's scheme, so a change leaves earlier returns as they were. Set whole with
`PUT /api/company-books/:companyId/vat/scheme`; `GET` gives them with the flat rate sectors. Refused
(`vatSchemeProblems`): rows out of order, before registration or after deregistration; a flat rate with no
sector, percentage or limited cost; and a move between cash and standard accounting inside a VAT period.

**A return filed is never moved unsaid** (`filedVatChanges`). A change to the schemes, or to the books'
settings, is worked out before and after for every VAT return filed. Where one's scheme or boxes would
change, or its period would be gone, the change is refused (422, `code: "filed-vat-periods"`, each in
`filedPeriods`) until `confirmFiledPeriods` names each such period (or is `true`). An agent's proposal that
would is refused outright. So moving to standard accounting the day after a filed return, with something
still unpaid from before, asks too: what was outstanding belongs in that return.

**Periods** are `vatPeriodsOf` (Deadlines, above), each with its due day (`vatReturnDue`), up to the
one running.

**Which return a posting is in.** A posting from a row, a row of yours or a journal (never an opening
journal, which is balances brought in, nor a period-end posting, which carries no VAT) is in the VAT
period holding the day its rule gives:

- by the scheme (`vatCountedOn`), with *p* the payment's day, *t* the tax point, the earlier of *p* and
  the day it was invoiced (`invoicedOn`; VATA 1994 s6(4): a payment received first is itself the tax
  point, as a deposit is), and a scheme counting either payments (`cash`; `flat-rate` by its cash method, the
  default) or tax points (`standard`; `flat-rate` by its `basic` method):
  - cash accounting: on *p*, the day paid or received (VAT Regulations 1995 reg 57; VAT Notice 731 paras
    4.4–4.5);
  - the scheme on *t* counts tax points: on *t*, so its later payment is not counted again (Notice 731
    para 3.1);
  - made while payments counted, and not paid when the company moved to tax points: on the last day
    before the move, when all outstanding VAT is due (Notice 731 para 6.4; Notice 733 para 9.6);
  - paid before an invoice in a later period, it is in the return for the day it was paid, which says so.
    For a purchase it also says that the VAT is reclaimed there only if the VAT invoice is held when the
    return is made (VAT Regulations 1995 reg 29(2));
  - made under the Flat Rate Scheme and paid under cash accounting, it keeps the flat rate (Notice 733
    para 9.6); the other way, it takes the flat rate (para 9.3);
  - an invoice not yet paid is counted only once the books have it: a journal on its day against
    `debtors:trade` or `creditors:trade`, or its payment coded with `invoicedOn`;
  - a source dated before incorporation is on the day of incorporation (The general ledger, Dates);
- a row of yours paid for the company: its own day, when you paid the supplier as the company's agent
  (reg 57: when payment is made), the supply being the company's because it meets the full cost
  (HMRC's VIT13400; VAT Notice 700). **A judgment**: the cautious alternative is to claim only when the
  company actually repays you, which the books do not do (crediting your director's loan is on the same
  day);
- a claim under reg 111 (`claim: "reg111"`): the first period, whatever its day: the VAT is treated as
  input tax of the first return (reg 111(3); Notice 731 para 3.2);
- a reverse charge: its tax point (`reverseChargeTaxPoint`; VAT Regulations 1995 reg 82; HMRC's
  VATTOS9450; Notice 700 para 15.12). A service received from abroad is supplied when performed, or when
  paid if earlier; one supplied over a period, at the end of each period it is paid or invoiced for, or
  when paid if earlier. So a payment for the period its line covers (`covers`) is at the earlier of the
  payment and that period's end; a payment whose line says no period is on its day, with a warning (if
  the service ended before it was paid, the tax point was then, perhaps in an earlier return). With no
  payment (a journal), the period's end when it was invoiced (`invoicedOn`), else a continuous supply's
  forced tax point, the end of the calendar year (Notice 700 para 15.12), the whole line at the first
  one in its period (a line running over more than one year is split by the owner); a journal saying
  no period, its day. Its working says so (`counted: tax-point`).

A posting on a day in no period (before registration, after deregistration) is in none.

**The boxes** under cash and standard accounting, from a period's postings (pence, debit positive, as posted; *t* the postings that are the
VAT, `part: tax`, *n* those that are the amount before it, `part: net`):

| Box | |
|---|---|
| 1 | −Σ *t* on the output side: VAT charged on sales, a reverse charge's output tax, a journal's output VAT (a refund to a customer takes it down) |
| 2 | 0: acquisitions of goods from the EU into Northern Ireland are not supported, and say so |
| 3 | box 1 + box 2 |
| 4 | Σ *t* on the input side: VAT on purchases (a row of yours paid for the company among them), a reverse charge's input tax, reg 111 claims in the first return, a journal's input VAT (a supplier's credit note takes it down) |
| 5 | \|box 3 − box 4\|, its direction shown apart: to pay when box 3 is more, to reclaim when less, else nil |
| 6 | −Σ *n* on the output side at the standard, reduced or zero rate, exempt, or supplied outside the UK (`abroad`: Notice 700/12 para 3.7 includes supplies outside the scope of UK VAT under Notice 741A); a sale on `turnover` coded `outside` is read as supplied abroad too (below); + Σ *n* of reverse charges (Notice 741A para 5.2) |
| 7 | Σ *n* on the input side at any treatment but `outside`: supplied outside the UK (a hotel abroad) included, reverse charges' included, and a reg 111 claim's amount in the first return beside its VAT in box 4 |
| 8, 9 | 0: Northern Ireland's goods to and from the EU, not supported |

**The Flat Rate Scheme** (VAT Notice 733; `chargeFlatRate`, `flatRateView`) changes boxes 1, 4, 6 and 7 for
what it covers:

- **The percentage** (`flatRateOn`): the one given (`flatRatePercent`), else 16.5% for a limited cost
  business, else the sector's on that day; less 1 point, where taken, until the day before the first
  anniversary of registration. Held in hundredths of a per cent, so 14.5% is 1450.
- **Turnover** *T*: Σ of the output postings, VAT included, at the standard, reduced or zero rate or
  exempt; not interest received, sales supplied abroad (in box 6, bearing no flat rate), what is not a
  supply, or capital goods below.
- **Box 1** = round(*T* × percentage), to the penny, half a penny away from nothing, once for each
  stretch at one percentage; + VAT in full on capital goods sold whose VAT was reclaimed; + a reverse
  charge's output VAT, as ever. The working shows each posting's part by running total, so the parts add
  up to the box.
- **Box 6** = *T* + sales supplied abroad + those capital goods, net + reverse charges, net.
- **Box 4** = VAT on capital goods bought in one purchase of £2,000 or more, VAT included (all of one
  source's lines on a tangible fixed asset's cost or `small-equipment`); + reg 111 claims in the first
  return; + reverse charges. **Box 7** is the net amounts of the same. Other VAT paid is said as not
  reclaimed.
- **Capital goods sold** (`disposals`): outside the scheme when the asset leaving in that VAT period had
  its VAT reclaimed, or when no asset is seen to leave, with a warning; else in *T*.
- **Limited cost test**, a warning only: goods that could be relevant (`cost-of-sales`, `office-costs`,
  `stock`, VAT included) are under 2% of *T*, or under the period's share of £1,000 (£250 a quarter, by
  whole months, else by days). It says so when the setting and the figures disagree.
- **Leaving**, a warning only: total income in the 12 months to the period's end, VAT included and sales of
  capital assets left out, over £230,000. The Notice tests it at the anniversary of joining.
- **Joining**, a warning only (`flatRateJoiners`): taxable turnover in the 12 months before the day it
  joined, VAT and capital assets left out, over £150,000. The Notice's test is of the year ahead. It is on
  the return it joined in, and in the answer to setting the schemes.
- **Purchases invoiced under cash accounting and paid after joining**: their VAT is not reclaimed, and the
  return says how much.
- **The gain.** The books post VAT as charged and paid; the return declares less. Difference = the VAT
  posted for these supplies (output less input) − (box 1 − box 4). The return offers a journal for it
  (Dr `vat`, Cr `turnover`), written only when you post it, and says when it is posted. A journal of VAT
  against turnover alone, with no VAT treatment (`gainJournals`), is no supply: it is in no test of
  turnover (leaving, joining, the registration threshold) and is not listed as left out.
- With no percentage the return is not ready.

Example: a photographer (11%) paid £1,200 with £200 of VAT: box 1 is £132.00 and box 6 £1,200. With £60 of
stationery, £10 of it VAT, the books hold £190 of VAT and £132 is declared, so the journal is £58.

**Two treatments outside the scope.** `outside` is outside the scope as not a supply at all (no
consideration: a grant, compensation, a donation received or paid), which Notice 700/12 paras 3.7–3.8
leave out of boxes 6 and 7. `abroad` is a supply outside the scope of UK VAT by its place of supply (a
service sold to a business abroad, a hotel abroad), which they keep in. `abroad` came after `outside`,
and the app had told the owner to code a sale of services to a business abroad as outside the scope: so
a sale on `turnover` coded `outside` is still read as supplied abroad (box 6), and its return says so,
asking for it to be coded `abroad` (or, if it is not a supply, moved off sales). Existing data stays
valid and its returns unchanged.

Left out of boxes 6 and 7, each listed in the working with why (`leftOut`):

- **not a supply**, whatever the treatment a coding gives: `directors-salaries`, `employer-ni`,
  `staff-pensions`, `depreciation`, `corporation-tax-charge`, `penalties`, `donations` (`NOT_A_SUPPLY`;
  Notice 700/12 paras 3.7–3.8: wages and salaries, PAYE and National Insurance, and expenditure that is
  not consideration for a supply);
- **outside the scope** (`outside`) on the purchase side, and on an income code other than `turnover`;
- **no VAT treatment** said, on a code that takes VAT (income, an expense, a fixed asset's cost): never
  guessed (accounting software leaves its "no VAT" items off the return too), but listed, so the owner
  can say one. A warning, not a check.

The balance sheet codes take no VAT, so loans, the director's loan, dividends, PAYE, Corporation Tax
paid, VAT paid to HMRC and transfers are never in a box.

**Pounds and pence.** Boxes 1–5 are exact sums in pounds and pence. Boxes 6–9 are whole pounds, a number
with zero decimals, as HMRC's Making Tax Digital API types them (and the paper return said "whole pounds
only"): the pence are left out (`poundsWithoutPence`: towards nothing, never rounded up), each from its
exact sum; no HMRC text says how they are dropped, and leaving them out never overstates. So £1,439.21 is
1,439 and −£100.42 is −100. Each box keeps its postings (`lines`: source, day, ledger, treatment,
amount), which add up to it (to its exact sum for 6–9).

**Ready to file** when the period has ended, the books cover it whole, and nothing stops it:

- a ledger check about something in it: a row not coded or coded where it does not fit, a row in another
  currency, a transfer leg alone, a journal that does not fit (none of which posts its VAT), a loan of
  yours not imported (`bank-not-imported`), VAT you paid claimed without an invoice to the company, a
  reverse charge not at the standard rate. A check that names its source belongs to the period that
  source's VAT is in, else to the period of its day; VAT on a day the company was not registered, and a
  reg 111 claim out of time, belong to the first return (after deregistration, to the last);
- rows posted to suspense in the period, net;
- books that start after the period does (`ledgerFrom`): what came before is not in them. A period that
  ends before they start is not worked out at all (before these books);
- **the cash accounting scheme's limit**, for periods ending under that scheme
  (`VAT_CASH_ACCOUNTING_RULES`; Notice 731 paras 2.1, 2.5 and 6.4): when taxable supplies in the 12 months to a period's end (sales at the standard, reduced or zero
  rate or with no treatment, the disposal of capital assets included; not services received, nor
  interest) reach the limit for leaving (£1.6 million), the scheme ends with that period and the VAT on
  everything outstanding is due then, which the books do not work out: that period and every later one
  is stopped (`cash-limit`). The supplies the scheme excludes (reg 58(2): payment not due in full within
  6 months, or an invoice issued before the supply) are not detected.

Warnings that do not stop it: postings with no treatment; a reverse charge paid with no period said; a
sale on `turnover` coded `outside`; and the final return's VAT on stock and assets held at
deregistration, due when over £1,000 (`VAT_DEREGISTRATION_ASSETS_RULES`; Notice 700/11), not worked out.

**State.** Filed (a VAT filing does it), filed late (after its due day); else before these books; else
open (not ended); else ready or not ready. A filed return whose books have checks left says "Filed; the
books have checks to clear" (in the CSV too), never "not ready to file". Overdue: not filed, its due day
passed (not one due before `deadlinesFrom`). The return to file next is the earliest ended and not filed
that the books reach (and not settled before `deadlinesFrom`), else the one running; with none (a
company deregistered with everything filed), the last return is shown. The periods list gives each
period's net VAT for its own period, as the books give it and as filed less the corrections of earlier
returns the filing included (shown beside it), so the two are on the same basis.

**A return filed, against the books.** For a period the books cover whole whose filing has its nine
boxes, each box filed (1–5 in pence, 6–9 whole pounds) against the books', with the corrections of
earlier returns the filing says it made put in (`corrections`, below: one due to HMRC added to box 1, one
due to the company to box 4, Notice 700/12 para 6.6; boxes 3 and 5 again from them): the difference is
filed − expected, and the filing is never changed. Likely causes, where the figures tell:

- boxes 1 and 4 both short by the period's reverse charge VAT (and 6 and 7 by its value, within a
  pound): the reverse charge left out, net nil;
- boxes 1 and 4 off by the same amount: VAT accounted both ways in one and not the other;
- box 1 or box 4 alone: VAT counted in another period, a claim without a VAT invoice, or a correction of
  an earlier return the filing included and the books do not know of;
- boxes 6 and 7 alone, within a pound: pence rounded rather than left out; by more, exempt, zero-rated or
  outside-the-scope items counted differently;
- box 3 not boxes 1 and 2; box 5 the other way.

**Errors on returns filed** (VAT Notice 700/45). For each period compared: output = the books' box 1 −
(box 1 filed − corrections in it), input = (box 4 filed − corrections in it) − the books' box 4 (positive:
input tax claimed too much), error = output + input, as HMRC sees it (positive: VAT the company owes).
What was corrected since: each later filing's `corrections` naming the period, and the filing's own
`disclosed`; uncorrected = error − corrected. **Each part has its own 4 years** (para 4.7,
`vatCorrectionDeadline`): output tax, and input tax claimed too much (input > 0), from the end of the
period; input tax under-claimed (input < 0) from the return's due day. A fully corrected net error
stays settled. Once output tax expires, a payment towards it cannot increase an input tax claim.
For an outstanding error, what counts is the parts still in
time less what was corrected (nothing, if that would change its sign), and nothing when every part is
out of time or the period is unsettled (it has a check to clear, so the difference may be the books');
deliberate errors, which have no such limit, the app cannot know. The running total adds up what counts,
in period order. Its net *N* may be corrected on the current return, the one for the period running
today, in which the errors are found (para 4.4): method 1, in box 1 when *N* > 0 and box 4 when *N* < 0,
when |*N*| ≤ £10,000, or |*N*| ≤ £50,000 and no more than 1% of that return's box 6 (para 4.3; box 6 so
far, provisional until the period ends). Otherwise, and for errors made deliberately, they are reported
to HMRC separately (method 2: online or in writing; form VAT652 was withdrawn in September 2025), which
may be chosen for an error of any size (`vatCorrectionMethod`, `VAT_ERROR_CORRECTION_RULES`).
Once the final return is filed, there is no return to adjust. The net error still shows, with
method 2 alone and no box 6 test.

The owner records what was done (`PUT /api/companies/:id/filings/:filingId/vat-corrections`): on the
later return, the earlier periods it corrected and by how much (`corrections`); on the return with the
error, that it was reported separately (`disclosed`). Recorded again for the same period, the amounts
add up (`addVatCorrection`, `addVatDisclosure`: a second part never replaces the first; the form shows
what is recorded already). The figures filed never change.

**Penalty points**, as information, never HMRC's count (`VAT_PENALTY_RULES`). Each return filed after
its due day, or not filed with its due day passed (not one due before `deadlinesFrom`), under the regime
of its period: points for periods starting on or after 1 January 2023, the default surcharge before (not
worked out), and no point for the first return after registration or the final one (Finance Act 2021
Sch 24 para 2's table). Below the threshold a point would expire on the last day of the month 24 months
after the month the return was due, 25 when it was due on a month's last day (`vatPointExpiry`: a
return due 7 May 2024 to 31 May 2026, one due 31 May 2024 to 30 June 2026); the count not expired by
today is indicative only, since at the threshold points stop expiring. The threshold goes by the length
of the period running (`vatFrequencyOfPeriod`: more than 20 weeks 2, more than 8 and up to 20 weeks 4,
8 weeks or less 5; so a short first period counts by its own length, not its stagger), beside the £200
penalty, what resets points at the threshold (a period of compliance of 24, 12 or 6 months, and every
return due in the previous 24 months submitted), and the adjustment for a change of frequency (annual
to quarterly +2, to monthly +3; quarterly to monthly +1, to annual −2; monthly to quarterly −1, to
annual −3; never below nothing), with each change in the company's schedule since points began.

**Late payment penalties**, as information beside a return with VAT to pay (`VAT_LATE_PAYMENT_RULES`;
Finance Act 2021 Sch 26), for periods starting on or after 1 January 2023: were none of box 5 paid by
the due day, nothing in the first 15 days, then 3% of what is unpaid on day 15 (`atFirst` =
round(box 5 × 3 ÷ 100)) and a further 3% of what is still unpaid on day 30 (`atSecond` adds the same),
and from day 31 a second penalty of 10% a year, daily, on what is unpaid; interest besides, not worked
out. A due day before the rates covered (1 April 2025) is shown without figures.

**Taxable turnover and the thresholds**, as information (`taxableTurnover`,
`VAT_REGISTRATION_THRESHOLDS`). In the 12 months to today, and to each of the last 12 months' ends (12 months to
28 February begin on 1 March, after a leap year too, here and for each scheme's limits: `yearTo`): −Σ
*n* on income codes at the standard, reduced or zero rate, −Σ income postings with no VAT treatment
(counted as taxable: nothing says they are exempt or outside the scope), and Σ *n* of reverse charges
(services received from abroad count at the same tax point as on the return, `reverseChargeTaxPoint`,
VAT Notice 741A para 5.7 and VAT Regulations 1995 reg 82). Leave out exempt sales, interest
(`interest-receivable`, exempt whatever a coding says), sales outside the scope or supplied outside the
UK, and `disposals` (supplies of the business's capital assets, VATA 1994 Sch 1 para 1(7)). The law
counts supplies by their tax point (Sch 1 para 1); the books count sales by posting date, so sales on
credit not yet paid are missing and, for a company not registered, the figure can be too low: the panel
says so. Set against the registration and deregistration thresholds in force on the day (£90,000 and
£88,000 from 1 April 2024). The deregistration test looks ahead (Sch 1 para 4: supplies in the year
"then beginning"), so past turnover below £88,000 is shown as a hint, not the test. Beside them, the same
12 months' taxable supplies with the disposal of capital assets against the cash accounting scheme's
limits (£1.35 million to join, £1.6 million to leave).

**Tested** (`tests/vat-return.test.ts`, `tests/company-ledger-api.test.ts`): each box at every
treatment, sales and purchases supplied abroad in boxes 6 and 7, outside the scope left out (but a sale
on `turnover` read from before), exempt interest, a reverse charge in boxes 1, 4, 6 and 7, credit notes
each way, pay and untreated purchases left out, the working adding up to each box, the pence of 6–9
left out either way (a negative box 6), cash accounting's days, a row of yours paid for the company with
and without an invoice to it, reg 111 claims in the first return with their amounts in box 7 (and out of
time), VAT before registration, a reverse charge on its tax point (paid, a journal invoiced or not, the
year's end) and the warning without a period, journals by their side and opening journals left out;
what stops a return and what does not (a check in another period), the cash accounting limit; the CSV
and its disclaimer, and a filed return with checks left; a deregistered company's last return; a filing
matching, filed late, leaving out a reverse charge, rounding its pence, and the filed net on the books'
basis; errors corrected on a later return or reported separately (in parts that add up), unsettled, each
part out of time on its own, the limits at their edges; penalty regimes, exclusions, overdue returns,
expiry, frequency changes and the table's columns by length; late payment penalties; the thresholds by
date and taxable turnover; the route, its CSV, future days refused, and the corrections it records
(owner only); and as properties over generated rows, that boxes 3 and 5 follow from 1, 2 and 4 and 6 and
7 from their exact sums, and that the returns' net VAT is exactly the VAT ledger's tagged movement from
registration on. The schemes (`tests/vat-schemes.test.ts`): the scheme in force and its refusals; each day
a supply is counted on; standard accounting with journals and invoices; every flat rate rule above with
the Notice's own examples; the gain's journal; a change of scheme; and as a property, that whatever the
schemes, every sale's VAT is in exactly one return.

### Corporation Tax (`analytics/corporation-tax.ts`, `companyCorporationTax`; `shared/corporation-tax.ts`; `shared/ct600.ts`)

`GET /api/companies/:id/corporation-tax?period=<a CT period's last day>` (absent: the period to work on
next) serves the company's Corporation Tax computations, worked out from its ledger and its period
accounts, never stored; `&format=csv` gives the CT600's boxes with their working, ending with the
"check everything yourself" disclaimer (`CT_DISCLAIMER`). Nothing is sent to HMRC: the owner files
through commercial software and records the CT600 and the payment here. The rules and their sources
are in UK_RULES.md, "Corporation Tax". Amounts are integer pence; the CT600's profit boxes whole pounds.

**Periods.** The CT periods are `ctPeriodsOf` (Deadlines, above), up to the one containing today, worked
out in order: what one carries forward (pre-trading expenditure, losses, non-trading deficits, the
pools, how each asset was relieved) the next brings in. A period starting before the books' first day
(`ledgerFrom`, else incorporation) is *before these books*: not worked out. With `ledgerFrom`, the first
period in the books brings in `books.taxBroughtForward` (the pools' written-down values, trading losses
from 1 April 2017, non-trading deficits, pre-trading expenditure, as the last computation gives them);
without it, a check asks for them (all may be nil). Losses and deficits of periods beginning before 1
April 2017 are given apart (`tradingLossesBefore2017`, `nonTradingDeficitsBefore2017`): they are relieved
more narrowly (below). An asset on an opening journal of such books is brought in, whatever its day (in the
pools brought forward, never bought here); one dated on or after `ledgerFrom` is a check (opening balances
are dated before the books start). The period to work on next is the earliest ended
with no CT600 recorded (not one due before `deadlinesFrom`), else the earliest ended with its tax not
recorded as paid, else the one running.

**From the accounts to the CT period** (CTA 2009 s52, s61; the period of account is the accounting
period at Companies House holding the CT period's last day). With *T* the day the trade started
(`tradeStartedOn`; none: not yet), each profit and loss posting but the tax charge is either:

- *shared by days*: a trading-phase item (dated on or after *T*: sales, expenses allowable or not,
  capital items expensed) is added up by code over its period of account, and each code's total
  `apportion`ed between that period of account's trading CT periods by their days (s52(3): "by
  reference to the number of days"), the parts adding up exactly; or
- *by date*: every other item dated before *T*;
- *loan relationships* (interest received and paid) on their own basis: by default each code's total
  over the period of account (as the accounts recognise it, period-end accruals included) shared by days
  between all its CT periods, pre-trading and trading alike (CTA 2009 s307(2A)–(2B); CTA 2010 s1172), the
  days in no CT period (before it came within the charge) taking a share that is taxed nowhere; or, where
  the owner says time apportionment would work unreasonably or unjustly (`loanRelationshipBasis:
  "accrued"`, s307(2C)), as accounts drawn up for each CT period would recognise them: each amount over
  the days it covers (`covers`, `coverParts`), else on its day.

A prior-period adjustment (`adjusts`) is in neither: it is no part of the period it is made in
("Prior-period adjustments", above).

s52 gives no other method for a trade's profits. Sales, interest or interest paid dated in no CT period
(before it came within the charge) are a check: something brought it within the charge sooner. A CT period may not run over its period of account's end (one set otherwise is
refused as not supported), nor may its period of account start before the books (its profit could not
be shared out from part of it).

**Adjustments** (each code's treatment, `LEDGER_CODES[].ct`), from the accounts' profit before tax for
the period (the parts above):

| Treatment | Adjustment |
|---|---|
| disallowable: `depreciation`, `formation-costs` (s53), `entertainment` (s1298), `penalties` (s1303; fines, s54), `donations` (s54) | added back |
| capital: `small-equipment` (s53: it takes capital allowances instead), `disposals` (balancing adjustments instead) | added back, or taken out |
| non-trading income: `interest-receivable` | taken out to non-trading loan relationships (s301) |
| loan relationship: `interest-payable` | kept as a trading debit (s297) once trading, with a note; before *T*, taken out as a non-trading debit (s301; not pre-trading expenditure, s61(3); the s330 election is not worked out) |
| allowable, trading income, before *T* | taken out to pre-trading expenditure; sales before *T* are a check |

The trading result before capital allowances is the accounts' profit with the adjustments.

**Before the trade starts** no trading profit or loss arises. Revenue expenses that would be allowable
gather as pre-trading expenditure: each period of account's are shared between its pre-trading CT
periods by days, as the trading result is (s52(3) by analogy), so a prepayment carried at its end never
leaves a CT period a negative line; the dated postings are the working. Presentation only: s61 treats
them all as incurred on *T*. Those in a period of account with no pre-trading CT period stay by date,
taken in by the next CT period (before it came within the charge). On *T* (s61(2)), those incurred within 7 years before it
(`PRE_TRADING_YEARS`), and any brought forward, are treated as incurred on *T*: a deduction in *T*'s
period of account, shared by days between its trading CT periods like any other trading item (with one
trading CT period, all of it there); older ones lapse, and are shown. Plant bought before *T* counts for
capital allowances from *T* (CAA 2001 s12), and waits until then. Interest is taxed all the while
(non-trading credits, s301); pre-trading expenditure is never set against it, nor is it management
expenses (s1219: cash on deposit until it is used in an intended trade is not normally an investment
business, s1218B, CTM08070), which the period says. From FY 2023, a pre-trading period with profits
whose books do not say whether the company is a close investment-holding company (s18N) is a check:
the rate turns on it, and HMRC says a company existing to trade without trading "would be exceptional"
(CTM60720). The owner says so (`closeInvestmentHolding`); the app never decides.

**Capital allowances** (CAA 2001 Part 2), for a trading CT period *P* of *D* days with the year's share
*y* = 1 for 12 months, else *D* ÷ 365 (`yearShare`):

1. *Plant*: each tangible asset on the register bought in these books (not cars, not intangibles; one
   brought in on an opening journal is in the pools brought forward), and each debit to
   `small-equipment` (main pool plant), counting on its day or on *T* if bought before. An asset that
   left before *T* never counts: an allowance, or a place in a pool, needs it owned at some time in the
   period (s51A(1)(b), s52(1)(b), s58(4)). Its qualifying
   expenditure *q* is its cost net of reclaimed VAT, less refunds by *P*'s end, and for a connected
   seller (`asset.connected`) at most `asset.marketValue` (s218; with none, its cost, and a note asks
   to confirm it). Money back on small equipment counts on its day, or on *T* if before it (as the
   equipment does), and nets against small equipment counting in *P* first.
2. *The annual investment allowance* (s51A): *P*'s limit *L* = £1,000,000 × *y* (s51A(6)), or less what
   `books.aiaAllocated` gives *P* when it shares one (s51B–51N). The owner's choice on an asset comes
   first (`asset.allowance`: `none`, the pool only; `first-year`; `aia`), then the default: the AIA on
   special rate expenditure, then main rate, by day, until *L* is used. None on plant from a connected
   person (s217), even when chosen (s230's exception for new plant the seller sells in the ordinary
   course of its business is named, not worked out).
3. *First-year allowances* (s45S, from 1 April 2023): on what the AIA did not cover, plant not from a
   connected person (s217), unused and not second-hand (`asset.used`; taken as unused, and said), not
   small equipment (whose condition the books cannot know): 100% (full expensing) on main rate, 50% on
   special rate. Both go by the day the plant was bought, which must be 1 April 2023 or later: for this
   test alone the later day s12 gives plant bought before *T* is disregarded (s50). When due, they are
   still given in the CT period that has *T*; the AIA is not affected. Plant bought on 31 March 2023 for
   a trade starting on 1 July takes the AIA, and what is left of it goes to its pool.
4. *The rest* of each item's *q* goes to its pool (`asset.pool`: main, or special rate, s104A).
5. *Disposals* in *P* (`asset.disposedOn`): the disposal value *v* = min(what it fetched, *q*) (s61,
   s62), what it fetched being `asset.proceeds`, else what was coded to `disposals` in *P* when it alone
   left then (more than one with nothing said: a check). Out of its pool, but the *relevant proportion*
   of *v* for plant that had a first-year allowance is a balancing charge, outside the pool: for full
   expensing, *v* × *f* ÷ *q* (s59A), and for 50%, *v* × *f* ÷ 2*q* (s59B), *f* the expenditure that took
   it. One that left before *T* never counts (1), and brings in nothing.
6. *Each pool*: *B* = brought forward + additions − disposal values. *B* < 0 is a balancing charge of
   −*B*, the pool then nothing. What is left of expenditure that had the 50% allowance, *A*, joins the
   pool after this period's writing-down allowance (CAA 2001 s58), so the allowance is on *W* = max(0,
   *B* − *A*): a *W* of at most £1,000 × *y* is written off in full (the small pools allowance, s56A), or
   the writing-down allowance is round(*W* × *r* × *y*) (s56(1), (3); s104D),
   *r* the yearly rate for periods beginning on its day (`WDA_RATES`: main 18%, 14% from 1 April 2026;
   special 8%, 6% from 1 April 2019). A period running over a change takes the hybrid rate *r* = *r*₁ ×
   *BRD* ÷ *CP* + *r*₂ × *ARD* ÷ *CP*, rounded up to two decimal places (FA 2026 s28; FA 2019 s31(5)–(7)):
   1 October 2025 to 30 September 2026 is 18 × 182 ÷ 365 + 14 × 183 ÷ 365 = 15.9945…, so 16.00%.
   Carried forward: max(0, *B*) less the allowance. The allowances are kept to the penny; GOV.UK's
   example of a short period claims £143.45 as £144 but states no rule, and the boxes round to the pound.

The net (AIA + first-year + writing-down − balancing charges) reduces the trading result. Balancing
allowances (only on the trade's cessation, s55(4), s65), cars, structures and buildings, short-life
assets, the super-deduction and the 40% allowance (s45U) are not worked out; a car or an intangible
asset held in *P*, a period before 1 April 2014 or over a change of the AIA limit is refused as not
supported.

**Losses and non-trading profits.**

- Trading profit = max(0, result); a loss (−result) is carried forward (CTA 2010 s45A, or s45 for a
  period beginning before 1 April 2017), the s37 claim said as an option, never made: against this
  period's total profits, interest included (s37(3)(a)), then back against the previous 12 months'
  only as far as the company carried on the trade then (s37(3)(b), (6)), so a first trading period's
  loss never goes back against pre-trading interest.
- Non-trading loan relationships: net = credits − debits; a profit is box 170, a deficit carried
  forward (CTA 2009 s463G), the s459 claim said as an option.
- Losses of periods before 1 April 2017 come off trading profits automatically (s45; box 160), and
  non-trading deficits of then off non-trading profits only (CTA 2009 s457; box 230). Total profits (box
  235) = trading profit − those losses + non-trading profits − those deficits. Then trading losses from 1 April 2017
  carried forward (s45A(4); box 285), then non-trading deficits carried forward (s463G; box 263), are
  claimed against total profits as far as they go: claims the company may make for less. Above the
  deductions allowance (£5m, s269ZR, s269ZW, pro rata) is not supported; within it, a note says the
  allowance must be specified in the return (s269ZB, s269ZD).

**The profit boxes in whole pounds** (`profitBoxes`): the CT600 prints ".00" against them. Each figure
is rounded to the nearest pound, half away from nothing (no HMRC text found says how pence go:
COM130040 rules out rounding to thousands on the form), and every total is the form's sum of the rounded
boxes: 165 = 155 − 160, 235 = 165 + 170 − 230, 295 = 263 + 285 (each deduction capped at what it is set
against), 300 = 235 − 295, 315 = 300. The tax is worked out on box 315.

**Tax** (`taxOnProfits`), on box 315's *N*, by financial year (CTA 2009 s8(5); CTA 2010 s1172):

- *N* is `apportion`ed between the period's financial years by days (whole pounds adding up to *N*).
- A year with one rate (FY 2015–16 20%, FY 2017–22 19%) charges it on its part.
- From FY 2023 (main rate 25%, small profits rate 19%, lower limit £50,000, upper £250,000, fraction
  3/200): consecutive years with the same limits and the same number of associated companies are taken
  together (HMRC's CTM03640: the period is split only where the limits differ, and a company associated
  only in one part does not reduce the other's). *a* is the number said for the period
  (`books.associatedCompanies`, `count`, and `secondYear` for its second financial year when it differs;
  none said: 0, with a note on the control test of s18E). The limits are *L* ÷ (1 + *a*) (CTA 2010
  s18D(3)) for a whole 12-month period, else proportionately reduced (s18D(4)) by Σ (days in each
  financial year ÷ that year's days, 365 or 366) (CTM03955; CTM03930, by days): 1 January to 30
  September 2024 has 91 ÷ 366 + 183 ÷ 365 of the year, an upper limit of £187,500.94. Augmented profits *A* are taken as *N*
  (exempt distributions are not tracked, s18L, said). *N* ≤ lower: the small profits rate (s18A); lower <
  *N* ≤ upper: the main rate less marginal relief round(*F* × (*U* − *N*)) (s18B, *N* ÷ *A* = 1), shared
  between the years by days; above: the main rate. Compared exactly, in integers.
- A close investment-holding company (`closeInvestmentHolding: true`) pays the main rate on all of *N*
  (s18A(1), s18B(1), s18N); box 4 says 2.
- So the year to 31 December 2024 (12 months) with *N* £56,620 and no associated company: 25% of
  £56,620 = £14,155, less 3/200 × (£250,000 − £56,620) = £2,900.70, so £11,254.30; HMRC's example in
  CTM03955 (to 31 December 2023, £175,000, two associated companies) gives £41,160.94.

Corporation Tax chargeable (box 440) = tax at the rates − marginal relief; with no reliefs in terms of
tax or income tax deducted worked out, it is box 475; box 510 adds s455 tax (box 480, below), and so do
525 and the tax payable, 528.

**Tax on loans to participators** (CTA 2010 s455; CT600A; `s455Rate`, uk.ts): the director's loan's
postings in date order, a debit balance (you owe the company) made of the loans that took it there,
each with its day, a credit repaying them oldest first. An opening journal brings in the balance before
the books start, even if dated later. Repayments clear that debt first, without a fresh charge on it.
What was lent in the period and still owed at
its end is charged at the rate for the tax year each part was lent; repayments after the end, by today
and within 9 months after it, relieve it (s458). The tax is box 480, in box 510 and the payable even
when the Corporation Tax is nil, and the period says the CT600A is needed; provisional until the 9
months are up. So £2,000 lent on 1 June 2024 (2024/25: 33.75%) is £675, and £500 repaid in February
2025 relieves £168.75: £506.25.

*Repaying and borrowing again* (s464ZA(1), before 30 October 2024 s464C; `matchLoans`,
participator-loans.ts; HMRC's CTM61630 and CTM61640), for repayments from 20 March 2013:

- In any 30 days, both ends counted: *R* is what repayments in them paid of loans made in periods before *P*, and *N* the
  loans made in them in *P* or later, for a period *P* that a loan in them was made in. When *R* ≥ £5,000 and *N* ≥ £5,000,
  min(*R*, *N*) of the repayments are of the new loans, whichever came first: the oldest loans' repayments go first, the
  earliest of them first, to the earliest new loans.
- **Each such match is one operation, and the next works on what it left** (s464ZA(4) and (5)): an amount of a repayment or of a
  loan that one has used is in no later *R* or *N*. So £4,000 left of a repayment is under £5,000, and is matched no more.
- **The Act gives no order to take the 30 days in.** HMRC's is used: the earliest it applies in first (CTM61630), and from the
  earliest again after each. Many 30 days hold the first repayment and loan it would match. Of those, the one that matches the
  most, that loan among it, is taken, since "any period of 30 days" will do.
- **Where the law leaves the tax open, the period says so** (`otherReadings`). Every order is tried of every 30 days, of the repayments in them and of the
  new loans, as the Act gives none: up to 2,000 ways or some 17,000 loans and repayments looked at in each search, and for more than four repayments or loans in one
  match, each of them first and last. So is every order of the 30 days with each match made of all its repayments in proportion, and with each match, and its £5,000, of one
  period's loans alone: those repaid, the new ones, or both. Where any gives other tax (£1 or
  more), the lowest and highest are given. A repayment can be split in any other shares too, so a period whose loans the rule can reach says that the ways
  tried are not all, even when they agree and perhaps none gives other tax; with one reading it says only where the rest
  of a repayment goes, as the Act does not. It says neither of loans made once all was repaid, after the last 30 days the rule applies in.
  What only 30 days that begin or end on a repayment would give (as HMRC's example in CTM61640 takes them) is said apart, as "any period"
  is against it.
- **Borrowing again soon**: a period says until which day a new loan could still add tax to it: the last of the next 30, in a later period, on
  which one would, however large (`soonNote`).
- **A repayment of more than is owed** leaves the company owing you, and only borrowing beyond that is a new loan. HMRC's example 2 in CTM61630 sets all
  of such a repayment against the new borrowing first: of £6,000 lent, £10,000 repaid and £6,000 lent again, it leaves £2,000 charged in the first
  period, and here it is in the second. The first period says so (`overpaidNote`) where a repayment in money by the 9 months after it was more than you owed, and that example's way leaves more of its loans owed: all that was
  repaid in some 30 days less the new borrowing after it in them, set against the loans before.
- The old loans are then owed as if that had not been paid; the new ones are repaid by it, so are not
  charged as well. What else was repaid by the end of the 30 days stays on the loans it paid, and what is repaid after them
  goes to the oldest loan still owed. So does what a later repayment had paid of a loan the rule has now repaid: no loan is
  repaid more than was lent.
- *N* leaves out what was itself repaid within the same 30 days (s464ZA(2)): £10,000 borrowed on 1 September
  and cleared with an old £20,000 by £30,000 on the 20th is not matched.

  Worked by hand from the Act, in years to 31 December, with the tax on what each year's loans still owe (33.75%):

  | | Lent, repaid (−) and lent again | Tax: 2024 / 2025 / 2026 | Another order |
  |---|---|---|---|
  | 1 | £10,000 on 1 Jun 2024; £6,000 on 12 Aug 2025; −£10,000 on 10 Sep; £6,000 on 9 Oct | £2,025 / £2,025 / – | none |
  | 2 | £20,000 on 1 Jun 2024; −£10,000 on 10 Sep 2025; £6,000 on the 15th; £6,000 on the 30th | £6,750 / £675 / – | £5,400 / £2,025 / – |
  | 3 | £20,000 on 1 Jun 2024; £20,000 on 9 Dec 2025; −£20,000 on the 31st; £20,000 on 20 Jan 2026 | £6,750 / £0 / £6,750 | £6,750 / £6,750 / £0 |
  | 4 | £20,000 on 1 Jun 2024; −£20,000 on 10 Sep 2025; £20,000 on the 15th; −£20,000 on 5 Oct | £6,750 / – / – | none; £0 by 30 days that begin or end on a repayment alone |

  1. 12 August to 10 September hold £6,000 and the repayment: £6,000 is matched. £4,000 of it is left for 10 September to 9 October.
  2. 10 September to 9 October hold it all: £10,000 of £12,000. The 30 days to the 15th, taken first, would match £6,000 and leave £4,000.
  3. 9 December to 7 January match all £20,000 with December's loan. None of it is left for January's.
  4. The 30 days to 15 September hold the repayment and the new loan, and not the second repayment, which comes after the 9 months. In
     the 30 days from 10 September the new loan is itself repaid, so they match nothing.
- *R* leaves out a repayment that is itself your income (s464ZA(6); `loanIncome`): a credit to the loan in a journal, as far
  as it is a dividend, or pay after what was held back from it. A dividend paid to your bank and paid back in is not one, nor is
  rent put to the loan, or PAYE you paid for the company (CTM61642). Pay alone in a journal with what was held back is all of
  the credit. With other lines there, a journal does not say which paid which, so there is a range:
  - *least*: the credit, less every other debit in the journal (the loan paid for those first);
  - *most*: the debits to `dividends` and `directors-salaries`, and the most of `net-wages` that can be yours (below); those to `accruals`, `provisions` and `creditors:other` beside a credit to PAYE;
    and those to these, `creditors:trade` and `debtors:other`, up to all that journals of your pay or a dividend ever put there, or moved on to there;
  - *likely*, which is used: those debits to pay and dividends, less the credits to the same codes; less PAYE credited (but for the employer's
    National Insurance in it, and a debit that undoes it) and pay still owed, both beyond any `cost-of-sales`, where staff's are; and less the other
    credits, but for the company's `staff-pensions` in `creditors:other`, and what is owed for costs (`creditors:trade`, accruals, VAT, an income or expense
    code, depreciation) up to the journal's other costs.
  - `net-wages` is yours as far as the journals that put it there were of your pay or a dividend: the same *least*, *likely* and *most*, of their credit to
    `net-wages` (`waitingPay`). So pay of £15,000 and PAYE of £5,000 you paid, put to `net-wages` and from there to the loan, is as if put there at once. What was put there
    first is likely paid first, whichever of the payment and the payroll is in the books first. Nothing says which was, so any payment can be of all that was ever put there and may
    not be yours (*least*), or of all that may be (*most*). What was brought in, or is paid beyond all that was ever there, can be either. So while all that was ever put there was your
    own pay there is no doubt, and with staff's in it too there is, to check. New pay put there by the journal that pays older pay can change places with it.
  - £20,000 of pay, £5,000 of PAYE held back and £5,000 of PAYE you paid for the company in one journal, £20,000 put to the loan: likely £15,000, at
    least £15,000 and at most £20,000, if the two PAYE lines undo each other.
  - Where the rule on borrowing again can reach a period's loans with such a journal's credit, the period says so (`unclearNote`), with the lowest and highest
    s455 tax by the readings tried: each journal at both ends, and where just £5,000 is not income, in every mix of up to 100, or fewer with many
    loans (5,000 loans and repayments gone through). Any other share of
    a credit can be income too, so it says that the readings tried are not all, and says so when they agree. With the most of each credit that is not
    income, the rule reaches all that it can by any reading; and a journal is out of it with no 30 days round it that have £5,000 lent and as much repaid.
    The warning of arrangements (s464ZA(3)) is for that reading too, where a journal that repaid the period's loans is open, and all such journals
    are by £2,000 or more together (`SMALL_RANGE`): National Insurance on a director's small pay is less in a year.
  - A day's credits repay the loan with what is not income first, in one journal or several: that is what the rule can match. Where the other way
    round on any of those days gives other tax, the period says so (every mix of up to five days, or each alone and all).
  - *To settle it:* pay or a dividend in a journal of its own lines. Pay that was waiting to be paid goes back to `directors-salaries` in one journal, and is put to
    the loan from that by another, both dated the day of the journal they replace, so nothing is counted twice or in another period. A dividend that was waiting stays to check: taken back and paid again, the Dividends tab would
    take it for the payment of another dividend of as much (`paidBy`, director-pack.ts). What was not yours (staff's pay, a bill, a pension
    contribution held back) passes through `general-expenses` in two journals of one day, which cancel out: no cost, allowance or other tax changes.
  - What the opening journals put to the loan is one balance, owed the day before the books began: no part of one repays another, nor is known as income.
- So the postings are read past the 9 months: 29 days more can undo the relief of a repayment on their last
  day, and until the end of the last of those days the relief is "so far". A loan cleared for the year end and borrowed again
  after it is charged though the balance at the end was nothing (`owedAtEnd` 0, `outstanding` more).
  `reborrowed` is what was repaid of the period's loans and set against new ones.
- £20,000 lent on 1 June 2024 (year to 31 December) is £6,750, with no relief, when it is repaid on 20
  September 2025 and £20,000 borrowed on 5 October; borrowed on 1 September and repaid on the 20th; or repaid on
  30 December 2024 and borrowed on 2 January. Borrowed again on 19 October, the 30th day from 20 September,
  it is the same; on the 20th it is £0.
- *Not worked out:* a repayment made while £15,000 or more was owed, with arrangements then to borrow £5,000
  or more again, is of the new loan however long after it comes (s464ZA(3)). The books cannot show what was
  arranged, so the period warns when such a repayment counts in its tax and £5,000 or more has been
  borrowed in a later period since, unmatched; with none borrowed yet, a note says what it would do. Nor do they show loans to
  your associates, which count with yours, or that a repayment was for a loan other than the oldest (CTM61600): a note says both.

Tested against the section worked out apart from its words (`tests/participator-loans-statute.ts`): over any loans and repayments of
three periods the answer is HMRC's order to the penny, is one of those that some order gives, and by none is a
loan repaid more than was lent. Every other order is found unless the search stops short, and wherever there is another it
says that something is open. And: with
all of it in one 30 days, and new loans of one period, what is matched is the lesser of the two; £1 more borrowed moves no period's debt by
more than £2 unless it brings a total to £5,000 or the order was open, and then that is said; and the rule against repayments going to the
oldest loan without it never leaves less owed of a period's loans and those before.

**The CT600's boxes** (`CT600_BOXES`, the CT600 (2026) Version 3, HMRC 04/26: UK_RULES.md, "The CT600"),
labels verbatim, each with its working: 1–4 (box 3, the tax reference, is left for you: never kept here;
box 4 is 0, or 2 for a close investment-holding company), 30, 35, 145, 155, 160, 165, 170, 230, 235,
260 and 275 (left blank: no claim), 263, 285, 295, 300, 305 (blank: qualifying donations not worked
out), 315, 326 (or 327 and 328 when the period runs over two financial years and the limits changed
between them or the numbers of associated companies differ, as the CT600 guide says), 329, the grid
330–425 (one line per financial year), 430, 435 (its fraction from the rates' table), 440, 470, 475,
480 (s455, above), 510, 515, 525, 528; capital
allowances 688/689 (full expensing), 690 (AIA), 693/694 (50%), 695/700 (special rate pool) and 705/710
(main pool) — 695 and 705 include the AIA on their pool's expenditure, as the CT600 guide asks —
qualifying expenditure 760 and 773 (only what took a first-year allowance: an asset the AIA covered in
part has that part in 770 or 775), 770 and 775, and amounts arising 780 (trading loss) and 795
(non-trading deficit). Profits, allowances and losses in whole pounds, tax in pounds and pence.

**Ready** when the period has ended and nothing stops it: its period of account's accounts are ready
(`periodAccounts`, "The period's accounts": every row coded, the bank reconciled…); an earlier period
in the books is ready or has a CT600 recorded; the figures brought forward are given (books mid-life);
and no sales before *T*, sales, interest or interest paid before it came within the charge, an opening
journal bringing in an asset on or after the books' first day, assets leaving with what each fetched
not said, close investment-holding status unsaid (pre-trading, above), or anything not supported.
Beside every computation, what to know: a company with no income or business has no period and no
return unless HMRC sends a notice, and tells HMRC within 3 months of coming within the charge; HMRC's
free filing closed on 31 March 2026, so the return goes through commercial software with the accounts
and computations in iXBRL. Warnings that do not stop it: a connected seller's market value to confirm, assumptions
said, claims the company may make, the s455 tax on a director's loan, and a repayment of one that
arrangements to borrow again would undo (above).

**State**: CT600 filed (or filed late) when one is recorded; else before these books; else open (not
ended); else ready or not ready. A CT600 recorded with `taxPayable` that differs from the books' figure
is marked. **Nothing to pay**: when a period has ended, is ready, the books give no tax, and neither a
payment nor its CT600 says so, the tab offers one click to record a £0 payment (the deadline's own
"Nothing to pay"); it is never recorded by itself.

**Tested** (`tests/corporation-tax.test.ts`, `tests/participator-loans.test.ts`,
`tests/company-ledger-api.test.ts`): HMRC's examples of repaying and borrowing again; HMRC's worked
examples (CTM03955's straddle with associated companies, CTM03930's short period by days), the limits'
edges and a close investment-holding company; limits by each financial year's days and associated
companies by year; the hybrid rates of FA 2026 s28 and FA 2019 s31 and the note by the table; whole
pounds; a trading year (adjustments, the AIA, marginal relief by financial year, the boxes and their
labels, readiness, the CSV); a pre-trading period (interest taxed, expenses waiting, plant deferred, the
close investment-holding check) and the release on *T*, with expenses older than 7 years lapsing;
losses and non-trading deficits carried forward and claimed; full expensing and its balancing charge,
50% over a shared AIA and its half charge, a pool's balancing charge, a connected seller, small pools
and small equipment, two disposals with nothing said, a car refused; books mid-life with figures
brought forward (and losses and deficits from before 1 April 2017 relieved narrowly); interest by days
and as accrued; an asset partly under the AIA in boxes 760 and 775; an opening journal misdated; small
equipment money back before the trade; sales and interest paid before the charge; a connected asset
chosen for the AIA; the s37 note; boxes 327 and 328; s455 with relief; nothing to pay, a CT600
differing, an earlier period not ready; the route and its CSV;
and as properties, that tax rises with profits between 19% and 25% (never more than the marginal rate
on a pound more), and that over generated plant no pool goes below nothing and what is relieved plus
what is carried forward is exactly what was spent.

### Questions about a company (`server/company-ask-tools.ts`)

What a model is given to quote about one company's books (ARCHITECTURE.md, "Company Ask"). Each tool
returns figures worked out elsewhere in this section, and the model adds up nothing.

- `company_vat`, `company_ct`, `company_accounts` and `company_director_loan` are `companyVat`,
  `companyCorporationTax`, `periodAccounts` and its loan statement, for the period named.
- `company_ledger`, over its days: for each ledger Σ debits, Σ credits and their difference (debits
  positive); income = −Σ on income codes, costs = Σ on expense codes but `corporation-tax-charge`, profit
  before tax = income − costs.
- `company_summary`: the latest accounts' figures, each account's postings to today, the deadlines not
  done, the dividends declared, and the reserve today (`reservesOn`, before dividends declared and not
  paid).
- `company_transactions`: the count, money in, money out and net over **every** match in pounds, in integer
  pence; only the rows listed are cut. Rows in another currency are counted and in no total.
- The scope (`companyScope`) changes no figure: a row of yours the books hold keeps its amount, day and
  coding, and loses only what says anything of you.
- **A figure the app computed** (`checkCompanyFigures`, `server/company-ask-figures.ts`) is read as Ask's
  are (§19), against these tools' own names:
  - a box's number says which box it is, and is never an amount; "Box 4" is the amount in box 4 alone;
  - net assets, net current assets, net VAT, reserves, profit before and after tax, turnover, tax, losses
    and the loan are each only the figure of that name; a plain "Profit" may be before or after tax;
  - a cost or money out may be given without its minus; a profit, net assets and the like without a sign
    are above nothing, and "Loss" or "Net liabilities" below it; net VAT "to pay" is not "to reclaim";
  - **the amounts in the answer's own words** are checked too: each is one a tool gave in the conversation,
    or one the question named. Any other lowers the confidence, and the caveat names it.

### The director's loan from the books (`director-loan.ts`, `loanMovements`)

Without books kept here, a director's loan's movements are your marked rows (§9). Once its company
keeps books here (`Company.books`), they are its ledger's postings to `directors-loan`
(`ledgerDirectorLoanMovements`), added up by source and negated to your side: a credit in the company's
books (it owes you more) is the loan you hold growing. A row of yours keeps its mark's id and kind; a
company row linked to loans of yours is "Lent" or "Paid back"; one coded to the loan alone is "Into"
or "Out of the company's account"; a journal's lines on it are a "Journal"; a link's fee is "Fee taken
on the way". The balance engine reads them as before, and balances you record still anchor them (each
one the books do not add up to is a check, above). A cost you paid before incorporation moves the loan
on the day of incorporation, as the books take it in; with `ledgerFrom`, the loan starts from the
opening journal's line on it.

So with nothing but your marks and links (every loan of yours linked to company rows or not linked,
every row paid for the company coded or not), the loan is the same as from your marks alone, on every
day outside a link's span (a linked loan moves on its company row's day, the day the money arrived in or
left the company's account), and its total the same; what only the books know moves it besides: a
journal's lines on the loan (a dividend declared and credited to it, pay owed to you) and a company row
coded to it (the company paying something of yours). Your other accounts, figures and pages never change
because the company's data is here: the loan is the one way it reaches you, and
`tests/company-scope.test.ts` checks exactly that.

**Tested** (`tests/ledger.test.ts`, `tests/company-ledger-api.test.ts`): the chart's lines and
treatments; VAT in a gross amount and on a reverse charge; coding, journal and link validation (the fee
tolerance, one to many and many to one, signs, the span); every source's postings with their signs; the
director's loan from the books against the marks; the checks; book rules' scope, order and VAT; the
store's refusals on every write path; automatic links made, kept and dropped; proposals; and as
properties over generated books (links exact, with a fee, split one way or the other, or none; rows paid
for the company coded or not; the company's rows coded or not; transfers; journals), that every source's
postings and the whole ledger add up to nothing, and that the director's loan from the books is the loan
from your marks plus what only the books know, on every day outside a link's span.

**Tested** (`tests/period-accounts.test.ts`, `tests/company-ledger-api.test.ts`): the month
conventions, residual value, a change of life from a day (and one already passed), a reduction of cost
and the credits that cannot be one, an opening asset's disposal before the books and a mid-month start,
trade creditors and debtors for covers invoiced, dividends against the reserve, comparatives as filed
or worked out, B and C from rounded sub-lines with share premium and provisions, the stricter
reconciliation (on the day, after with the rows adding up, not after alone, never approximate), the lock
on every write path (and moved by the owner), months counted,
depreciation to a day, each period's charge and its sum to the cost, policies and the check without one,
amortisation, disposals (the charge to the month it left, cost and depreciation taken away, the loss),
the refusals and checks for fixed assets, an asset on an opening journal; each case of covers with its
balance sheet code; the period's profit and loss, trial balance, balance sheet (K is capital and
reserves), retained earnings closed into the next period, the whole-pound derivation, the register, the
loan statement, reconciliation (reconciled, differs, rows only), what stops "ready" and what does not
(a check after the period end), drift against a filing, the route; and as properties, that depreciation
to date never falls and reaches the cost, that charges and disposals add up and the register empties
when an asset leaves, that each period recognises its part of a cover and each period end carries
exactly what is not recognised yet, and that over generated rows every period balances and K is capital
and reserves.

## 23. The Planning Lab (`shared/planning-lab/`, `analytics/planning.ts`)

Four what-ifs over your own figures: a scenario is a temporary layer over your data and assumptions,
worked out in the browser by pure functions. Nothing is stored. Every tab says it is arithmetic on
assumptions, not financial or tax advice.

### Where it starts (`GET /api/planning/defaults`)

Your own accounts only; a company's never reach it (`tests/company-scope.test.ts`).

- **Tax:** pay is the salary in Settings, else a document's taxable pay with the contributions taken
  before tax added back. Other income and contributions are the last tax year's when its documents cover
  its pay in full, else this year's so far. Pensions received are boxes 8, 11 and 16 of that year's return; the rest of its
  pensions and benefits, such as Jobseeker's Allowance, is other income, as a student loan counts it. The student loan plan and the separate Postgraduate Loan
  answer both come from that pay year's return, as do the treaty rates foreign tax is credited at. Allowance carried forward is §11's; a year not known gives
  nothing.
  - **In another tax year** (`inTaxYear`), each earlier year keeps its own unused allowance, and one the start
    does not have gives nothing until you enter it. From 2026/27 with £60,000, £50,000 and £40,000 left of
    2023/24, 2024/25 and 2025/26, a plan for 2025/26 has nothing of 2022/23, £60,000 and £50,000; one for
    2027/28 has £50,000, £40,000 and nothing of 2026/27, which is not over. An amount you change stays with its
    year while the plan is for one that does not use it, and is there when you go back. "The same income in" two
    tax years counts each year's own earlier years the same way.
- **Drawdown:** balances by wrapper today; what is paid in and spent, the last 12 covered months (else the
  last 3) (§3); the return, its range, volatility and charges, those of your market and pension accounts
  as one portfolio (§4), with a cash ISA in it at its interest and no volatility. With nothing invested,
  the general assumptions. The State Pension, the day it starts and final-salary income are §7's. Each
  final-salary pension starts at its account's `payableAge`; those with none start together at your retirement age
  in Settings (from 50 to 100), and a note names them. One with a rule of its own for how it rises is kept apart from
  them, at that age. Where an account has no rule, its pension is taken to match inflation, and a note says so. The yield of general
  investments is the dividends those accounts paid in the last tax year (§11, on their own rows or on a
  document about them) ÷ their value today, never under 0 or over 20%. Dividends paid into other accounts, such
  as your own company's, are not in it: £2,000 from £100,000 of investments beside £30,000 from a company is 2%.
  - A document that names no account is about your general accounts at its provider only when you have no ISA
    or pension there, or its words say a general account ("GIA", "non-ISA"); never when they say an ISA (a
    Lifetime or Junior one too, or "individual savings account"), a pension or tax-free. Else only what the accounts'
    own rows show counts, and with none a note says the document is left out. £2,000 for the account and £5,000
    of "ISA dividends" in one document is 2%.
  - The provider is one you added when the document gives its whole name (any case, with or without "Ltd") and you
    have an account there; else the one in the built-in list whose name is in it. "Vanguard Friends Broker" is
    the one you added by that name, not Vanguard.
  - A document for a period, or with no dates (then the year), may give the dividends on the account's own rows
    again. When it is not matched to those rows, and there are some in its period, they count and the document
    does not: £2,000 on the rows of one account beside a document of £2,000 for the year is 2%, not 4%. Its
    amount is not compared with theirs. One with a single date is taken as a voucher for one payment, and
    counts beside the rows unless it is matched to the credit that paid it (§11): a payment that is not matched is
    counted twice. An adjustment under nothing always counts.
  - With several general accounts at the provider, it counts towards them all when each has a value: £2,000
    from a provider with two accounts of £100,000 is 1%. When one of them has none, it is left out in the same
    way, and the note names that account. It is also left out when any of them has dividend rows of its own in
    its period, which count instead: £1,200 and £800 on the rows beside it is still 1%. When another of them has
    none in that period, its dividends may be missing, so a note names it: £500 on the rows of one is 0.25%.
  - **Rows that may be incomplete.** When the accounts' own rows count instead of a document, a note says the yield
    may be too low if both hold: the rows come to less than the document, and an account's records miss days (§3,
    **Missing days**) of the document's period in that tax year. Days another counted document is for are not
    missing. £500 on the rows of an account with records for half the year, counted instead of a document of £2,000
    for all of it, is 0.5% with the note; with records for the whole year there is no note. The yield is the same.
  - An account with no value today is in neither part: its dividends are left out, and a note names it.
    £2,000 from £100,000 beside £5,000 from an account with no value is 2%.
- **Lifetime ISA:** its value, your payments and bonuses. Recorded bonuses under 80% of the bonus rate on
  the payments mean some came inside a transfer: then all that went in is split by the rate.
- **Debt:** mortgages, loans and cards you owe on, with §4's rate and payment (else a card's minimum).
  Student loans are left out. Cash is what is accessible now less cards. Essential spending is housing,
  bills, health and education, with groceries, travel to work, childcare, insurance, tax and debt payments,
  without the gym.
- Choices, not forecasts: the plan runs to 95, £200 more a month, and 10% of a mortgage free of an early
  repayment charge each year. Each is a field you can change.

### Tax and taper (`planning-lab/tax.ts`)

One year's outcome is `computeTax` (§20) on the figures given, with:

- **Your pension contribution** P: by salary sacrifice, pay for tax and National Insurance is pay − P; by net
  pay, pay for tax only; by relief at source, the bands are widened by P and it costs you P less basic-rate
  relief on what counts. A sacrifice or net-pay contribution is at most the pay.
- **National Insurance:** Class 1 on a twelfth of the pay after a sacrifice, twelve times (§17); Class 4 on
  profits, held to the year's maximum beside a job (`class4Beside`). With L and U the profits limits, C the
  Class 1 at the main rate and M = max(0, (U − L) × 6% − C), it is at most M + 2% × max(0, min(profit, U) − L −
  M ÷ 6%) + 2% × max(0, profit − U). £30,000 of pay and £30,000 of profit: C is £1,393.92 and M £868.08, so
  £868.08 + 2% × £2,962 = £927.32, not £1,045.80.
- **Student loan:** on the greater of two incomes. Payroll takes it on the pay National Insurance is on,
  which only a sacrifice lowers. A return takes it on earned income (taxable pay, profits and pensions received) and
  all unearned income (interest, dividends, rent and other income) once that is over £2,000, less relief-at-source
  contributions (§20, HMRC's stage 27), but gives back nothing payroll took. On Plan 1 in 2026/27, £30,000 of pay and
  £1,900 of pension is 9% of £5,000, £450; £30,000 of pension and £500 of interest is 9% of £3,100, £279.
- **Child Benefit:** the weekly rates (`CHILD_BENEFIT_RATES`) for the weeks whose Monday is in the year.
- **By kind of income:** the lines of the liability. Before 2027/28, and in Scotland, property income is the
  top slice of the income it is taxed with, the personal allowance going against the rest first.
- **The pension allowance:** threshold income = income − relief-at-source contributions that have relief (at
  most the higher of £3,600 and pay with profits: FA 2004 s190, s228ZA(5)) + pay sacrificed;
  adjusted income = income + net-pay contributions + pay sacrificed + the employer's. The taper, the carry
  forward (earliest first) and the money purchase allowance are §11's. What nothing covers is charged as
  the top slice of taxable income at the rates pay has (FA 2004 s227).
- **Foreign dividends:** two amounts. All the tax taken off them (`foreignTax`) was never received; what of it the UK
  credits (`foreignTaxCredit`, at most the treaty rate, §20) comes off UK tax. The rest waits to be reclaimed
  abroad, so it is not in take-home: £1,000 with £300 taken off and £150 credited adds £700 to £30,000 of pay in
  2026/27, and £671.25 to £70,000 (£178.75 of UK tax less £150). Until you say how much is credited, all of it is.
- **Take-home** = income received + Child Benefit − your contribution's cost − gifts − everything taken.
  **Kept altogether** = take-home + what went into the pension, yours and the employer's.

**Marginal rate.** Between two levels of pay, the change in what is taken ÷ the change in pay, with the
student loan and Child Benefit charge before their rounding to whole pounds. The axis is looked at in
multiples of £12 (twelve equal months, and whole pairs of pounds for the tapers), between which each
deduction is a straight line. A stretch is halved until each is straight, within it and beside both its ends,
so the work does not grow with the pay. A threshold is where the lines either side of it cross. Stretches
with the same rate (within 0.15 points, part by part) are one.

- **Taken once:** where the lines either side of a threshold do not cross, the gap between them is an amount,
  not a rate, and is given apart (`steps`): the savings allowance falling to £500 or to nothing with interest
  over it, or the pension allowance starting to taper. It counts from the first whole pound past the threshold,
  the last pound of the axis included. The axis is looked at a little past its end, so a threshold there has a
  line after it too; where another threshold is too close for one (a line is more than two of the multiples of
  £12), or the lines cross in the same £12, the amount is found pound by pound, if it is £2 or more. So £7 at
  £43,634 of pay is given apart, though Scotland's higher rate starts £28 on and the lines meet there.
- **For a contribution,** the same with the sign changed, plus, for relief at source, the basic-rate relief
  added on what of it counts: 1 − the fall in take-home for each pound that reaches the pension.

**Out of a threshold:** adjusted net income less the threshold, in whole pounds up, as a contribution made
the same way; its cost is the fall in take-home. Not offered when the pay cannot cover it.

**2026/27 against 2027/28:** the same inputs under each year's rows of `uk.ts`. Where a row is not set yet
(the Scottish bands, student loan thresholds, Child Benefit), the year before stands and the page says so.

### Drawdown (`planning-lab/drawdown.ts`)

Year by year from today's age, in future pounds; today's money = ÷ (1+π)^t. With G the year's growth after
charges and i the interest on cash:

- **While you work:** each wrapper V ← V·G + c·(1+γ_c)^t·Σ_{k=1…12} G^(k/12), c the monthly payment. A
  Lifetime ISA's payments stop at 50 and have the bonus added, within the year's limit. Pay, tax on it and
  a State Pension or other pension paid before you stop are not counted.
- **Each retired year,** at its start, spending S·(1+π)^t is met in this order until it is covered:
  1. the State Pension, SP·(1+g_sp)^t for the part of the year it is paid, and any other pension. It is
     paid from the day §7 gives, HMRC's forecast before the timetable; at an age that is not yours, or with
     no date of birth in Settings, from the timetable's. A forecast of 1 March 2063 for someone born on
     1 March 1990 pays nothing at 68 to 72, when the timetable alone would pay from 1 March 2058.
     Other pensions are those whose age you have reached as the year begins, each final-salary pension at its
     scheme's age and rising by its own rules (below): £7,250 a year from 60 and £4,600 from 65, for someone who
     stopped at 58, is nothing at 58 and 59, £7,250 at 60 to 64 and £11,850 from 65, in today's money, when both
     match inflation;
  2. the steps of the order chosen (below); each is drawn only as far as it is needed, so that what is
     drawn less the year's tax is the spending.
- **How a final-salary pension rises** (`shared/pension-increases.ts`). With P its amount a year in today's money,
  s = max(0, its age − your age today) the years until it is paid, and t ≥ s, it pays in future pounds
  P·(1+r_d)^s·(1+r_p)^(t−s), so P·((1+r_d)/(1+π))^s·((1+r_p)/(1+π))^(t−s) in today's money. r_d is its revaluation,
  r_p its increases once paid, each by its rule:
  - `inflation`, and where there is no rule: π. Both factors are then exactly 1, so it pays P in today's money
    every year, to the penny what it paid before there were rules;
  - `inflation_capped`: min(cap, max(floor, π)); with no floor, min(cap, π), which falls when prices do;
  - `fixed`: its rate, whatever π is. 0% is a level pension.
  - The change of rule is at the scheme's age, also when you are still working then. Past that age today, s is 0
    and only r_p counts.
  - £10,000 paid now with a 2.5% cap is, after a year of 4% inflation, £10,250, worth £9,855.77 (1.44% less); at 2%
    it is £10,200, worth £10,000. Level, at 4%, it is worth £6,755.64 after ten years.
  - £7,250 from 60 for someone of 58, up to 5% until paid and up to 2.5% after, at 4%: £7,841.60 at 60, still worth
    £7,250, and £8,037.64 at 61, worth £7,145.43.
  - The law caps revaluation over the whole wait and not year by year. Inflation here is the same every year, in the
    simulated range too, so the two are the same. In life they are not: a year over a cap is not made up by one
    under it once a pension is paid.
  - π is the inflation assumption (CPI). There is no assumption for RPI, so a rule that follows it is not modelled:
    use CPI, or a fixed rate.
  - Tax is on the future pounds, so a pension that falls behind prices falls behind bands that rise with them.
  - Any other pension, entered as one amount, is O·(1+π)^t.
- **Savings steps:** general investments up to the gain the year's capital gains exemption covers, cash, the
  rest of them, ISAs, and from 60 a Lifetime ISA.
- **While a pension is open,** by the order chosen: taxed pension to the top of the basic rate, then savings, then
  more pension; taxed pension to the personal allowance, then the same; savings first; pension first. A year
  counts a pension or Lifetime ISA as open when it is open as the year begins.
- **While it is shut** (`pensionOpen`: under 55, or from 6 April 2028 under 57) nothing comes from the untouched
  pension: no withdrawal, no move into drawdown and no tax-free cash. So one open at 55 shuts again for anyone 55
  or 56 on that day: born on 1 June 1972, £20,000 a year, a quarter of each withdrawal tax-free, from a pension
  alone is all short at 56, in December 2028, and met at 57.
  - What is already in drawdown still pays, taxed, in the same order (HMRC's Pension Schemes Newsletter 180, April
    2026; the Order for it, with article 43A, is still a draft: [UK_RULES.md](UK_RULES.md), "Pensions"). The same
    person with £160,000, no growth and £40,000 a year, tax-free cash first, has £69,720 in drawdown after the
    year at 55. At 56 it pays £46,857.50: £40,000 and £6,857.50 of tax.
  - A plan starts with nothing in drawdown: there is no input for a pot already there today.
- **Tax-free cash:** a quarter of each withdrawal, or in stages (flexi-access): taxed income up to the
  personal allowance, then tax-free cash from moving pension into drawdown, then taxed income. Both stop at
  the Lump Sum Allowance less what was already taken, in pounds of the day: it does not rise with prices.
- **Tax:** `computeTax` on the pensions, the taxed withdrawals, the interest and dividends on what cash and
  general investments held as the year began, and the gains sold (a sale takes its share of the cost). Its
  bands rise with inflation, or stay in pounds, as chosen. The rates are each tax year's.
- **Short:** what no step covers, when it is over £1. **Locked:** short while untouched pension you hold is not open.
- What is left grows by G; pensions over the spending go into cash.

**The central path** has G = e^m·(1−f), the median (§5). **The range** is 400 paths from a fixed seed
(mulberry32): each draws its mean return once from N(μ, δ), δ as in §6, then each year
G = e^(m + s·z)·(1−f). The band is the 10th to 90th percentile of the total, in today's money; "paths that
last" is the share never short. A simulated year is funded to within £1.

With nothing drawn, the central path is `momentPath`'s mean when σ = 0 (to the penny) and its median of a
lump sum, and the simulated percentiles are its band's.

### Lifetime ISA (`planning-lab/lisa.ts`)

- Today's value is split into your own money with its growth, and the bonus with its growth, by what was
  paid in of each. Both grow at the median return after charges; payments go on monthly until 50.
- **Charge** = the withdrawal × the rate for its day (`lisaWithdrawalChargeOn`), to the penny: nothing on a
  first home at or under the cap or from 60; 20% on one over it from 29 October 2026, 25% before; 25%
  otherwise. It takes the bonus part first, then your own.
- With a bonus of a quarter of what you paid, 25% of it all is the bonus part and 6.25% of your own; 20% of
  it all is exactly the bonus part. So over the cap it leaves what the same payments in an ISA would have.
- **What the cap costs:** the charge on the day you buy; a home a pound over it costs the cap plus that.
- The day you buy is at most 50 years ahead.
- **To 60:** today's value grown to 60, against (1 − charge) of it grown the same way in an ISA; both ÷ (1+π)^years.

### Debts (`planning-lab/debt.ts`)

Month by month in whole pence, for at most 50 years:

- Interest: a mortgage's yearly rate ÷ 12; a card's or loan's APR as (1+r)^(1/12) − 1.
- Each debt gets its own payment. Then the extra, with the payments of debts already cleared, goes on one
  debt at a time: the dearest first (avalanche) or the least owed first (snowball). "As you pay now" does
  neither.
- A plan stops short of the 50 years, as one that never clears, once a year has brought what is owed no lower:
  - as you pay now, what is owed altogether;
  - where payments move on, every debt, as the next to clear can turn it round; and only over a year after the
    last early repayment charge with an end date has ended, as more of the extra then comes off. Rates and
    payments stay as they are, so nothing else changes later.
- **Early repayment charge** e, while it lasts: extra within the free share of the balance at the start of
  each 12 months is free; past it, x of the extra takes x/(1+e) off the debt, the rest being the charge.
- **Saved** = interest as now − interest − charges. Not given when a payment never clears its debt.
- **No payment recorded** is not a payment of nothing: the debt is left out of the comparison, and the page
  asks for it. In the runway, a rise in rates then costs the interest on what is owed.
- **Overpay or invest:** over the months the debt would take as now, for the same money each month. Overpaying
  puts the whole payment in an ISA once the debt is gone; investing puts the extra in all along. They are
  compared at the end, at the ISA's median return after charges, and at its low and high returns. The return
  at which they match is found by bisection: with no charge, the debt's own effective yearly rate. The page
  says when either way pays more into the ISA in one tax year than its allowance, the freed payment included.

### Runway

Months = cash ÷ (spending + the rise in mortgage payments − income still coming in). Income falls by the
share chosen. A rise in rates puts a mortgage's payment up to what clears it over the same months. Also at
essential spending. "Covered" when income meets it all.

### Links

A tab's inputs as query parameters. The address holds only what differs from where it started (and only the
tab in privacy mode); "Copy scenario link" holds them all, with the unused allowance of years the plan does not
use (`cfo`). Other income (`other`) is never written without the pensions received (`pinc`): alone, it is from an address made
when one field held both, so the pensions are nothing and yours are not added. `fcred` is `all` when all the foreign tax is credited. A value outside its field's bounds is ignored. Neither holds a name or a date of birth, and debts
are named from your own data or by their kind.
A final-salary pension is its amount and age (`7250_60`), then, unless both its rules match inflation, the rule until it is
paid and the one after: `7250_60_c5-0_f3` is CPI from 0% to 5%, then 3% a year (`i` is inflation). A
pension given with no rules matches inflation, as it did in an address made before there were any, whatever the account says
now. An address that gives no pensions leaves them, and their rules, as the account has them. It holds up to 100.

### Privacy mode

What stays readable is the same whoever the figures are. So the ages, dates and times worked out from yours
are hidden with the amounts, in the charts' tables too; an axis of them has its labels evenly spaced, as round
ones would give its scale away; what is said only of some incomes, prices or payments is not said; every line
of a comparison is listed, at nothing too; and the marginal rates are not drawn, as where they turn is a tax band.

**Tested** (`tests/planning.test.ts`, `tests/planning-ui.test.ts`): the outcome against `computeTax` for
generated incomes, each kind adding up to the penny; the taper's zones and rates; the drawdown against
`momentPath`; every retired year's sources, tax and shortfall adding up to its spending, no pension before
it opens and no more than the Lump Sum Allowance; the 20% and 25% charges by hand; every pound of a payoff
accounted for; the overpay break-even; links there and back; and the page's markup, for a readable figure
or an unnamed field. `tests/planning-privacy.test.ts` draws each tab in privacy mode for people as unlike as
can be, and compares what can be read.

## 24. Capital Gains Tax on shares and funds (`shared/cgt.ts`, `analytics/cgt.ts`, `analytics/cgt-holdings.ts`)

The law and its sources are in [UK_RULES.md](UK_RULES.md), "Capital Gains Tax on shares". Arithmetic on your
records, not advice. Units are integers of 10⁻¹⁰ of a share, money integer pence, and one is divided by the other
only where a cost is shared out, rounded once to the penny: `part(cost, u, U) = round(cost × u ÷ U)`.

**What is read.** `tradeOf` every row of your taxable accounts: those that hold investments and are no ISA, no pension,
no crypto account and not a company's. A trade's day is the day it was made (`transactionDate`, else `date`).

- **One pool for each share**, across all those accounts, by its ISIN. A row with none goes by its SEDOL (a UK
  share's is inside its ISIN), its ticker or its name, when another record of yours gives that beside one ISIN; a
  code that goes with two is said, and the gain is not worked out.
- **A purchase's cost** = the cash that moved, which has its fees and stamp duty in it.
- **A share given to you** cost its units at that day's price; with no price, its cost is not known. No money moved, so nothing in
  the row shows which way round its platform printed its exchange rate. The rate published for the day is taken, and settles
  it; a platform's more than 5% from that, whichever way round it is read, is to check. With none published, the platform's
  is taken, the way round nearest to any other rate known (Settings', or a later one), always to check.
- **A sale's gross proceeds** = the cash + the fees and tax its row gives. Net proceeds = gross less those. A charge is never made
  up from a price, which may only be rounded: when units at their price are more than £25 and more than 1% from what came
  in, and no charge is given, what came in is counted and the sale is to check. So is one with a charge in a currency its row gives no rate for.
- **In pounds**, each at its own day's rate (§2, "Exchange rates"; CG78310). An amount already in pounds for a share
  priced in dollars is at the platform's own rate that day, which the money bears out. No rate: the gain is not known. A published rate
  stands for a day up to 4 days after its own (a weekend with bank holidays beside it). One carried further, a month's
  rate among them, or one that is not published for the day at all (Settings', or a later one): worked out, and to check. This is stricter
  than the 31 days of §2: a return is to be right to the day.
- **Gilts are left out** (`isGilt`): no gain on one is taxed and no loss on one counts (TCGA 1992 s115(1)(a), s16(2)). A sale of one
  is in no box, no total and no limit, whether or not its row says how many units, needs nothing settled, and is listed apart.
  A profit on a gilt strip is income instead (ITTOIA 2005 s443), and is not worked out.
  - One with an ISIN that is not the UK's is not a gilt, nor is one with a fund's, a note's or a bill's name, whatever type it was
    given: research fills types in too, and nothing records who gave one.
  - Past those, an instrument given the type `gilt` is one before anything else is looked at. It is matched by its codes, its
    name or any of its `aliases`. One given as a fund, ETF, trust, share, money market fund or crypto is not one.
  - Else every row and holding of it is read, in no order. One priced in anything but pounds or pence is not a
    gilt. Nor is one with "$", "€" or another currency's sign in a name.
  - With no ISIN, a "Treasury Bond" is another country's, whatever parts the words ("Treasury-Bond", "Treas. Bond"). So is
    one with other words between them ("Treasury 4.5% Bond 2036"), unless it says "UK", "Gilt" or the like.
    With a UK ISIN, "UK Treasury Bond 4.25% 2027" is a gilt.
  - With a UK ISIN, "UK" or "United Kingdom" with an interest rate and a year is enough ("UK 0.125% 31/01/28"), when no
    name it has says more.
  - It is one when a name it has gives its interest and the year it is repaid, says "Treasury", "Exchequer", "Gilt", "UKT" or
    "UK Government", and has no word that a gilt's name does not (`GILT_WORDS`): a country, a company, a fund, a note or a bill. A shorter name
    on another row changes nothing. With no UK ISIN, no word such as "UK" or "Gilt" and nothing that says it is priced in
    pounds (a sale you typed), "Treasury" alone is not enough.
  - It is also one by its London ticker (`TN28`, `T26`, `TR30`, `TG34`) in pounds, unless a name it has says otherwise.
  - Anything else is taxed: tax that is not due can be seen and put right.
- **A joint account's** units, gross proceeds, fees and cost are your share, each rounded on its running total, so that
  what was all sold leaves nothing.
- **Splits**: new units ÷ old, all of a share's lots on an account and a day added up on each side, as the simplest ratio both allow
  (3 for 2, 1 for 10; one such as 21 for 2 is no split's, and is said). One that several accounts record within 7 days is one
  split. A share's new ISIN after a consolidation is the same share. Trading 212 exports imported before `csv-3` left the
  rows out: those are read from the document kept with the import, counted, and to check until you record them (DATA_FORMAT.md, "Trades").

**Matching** (`matchShares`). A day's purchases are one purchase and its sales one disposal. Then:

1. same day: `min(sold, bought)`, for every day before anything else;
2. 30 days: for each disposal, the earliest first, the purchases with `day < bought ≤ day + 30`, the earliest first, of what is
   left of each. Across a split of `to` for `from`, `u` sold are `u × to ÷ from` bought. A unit is matched once, and what is
   matched here never enters the pool;
3. the pool. Each day in turn: splits (units × to ÷ from, cost unchanged); shares that came for others; opening holdings; shares
   moved in at no known cost; what a demerger takes of the cost; capital paid back; purchases not matched; income a fund kept (cost up, units
   unchanged); equalisation; what is left of the day's disposal, at `part(pool cost, units, pool units)`; then a takeover, which takes all of it.

**A `whole` opening holding** is the shares you physically held at the start of its day, and what those cost. It takes the place of the
pool, but for one thing. Shares sold before that day and matched with ones bought on it or after (step 2) were gone from your hands, and by the
rules had not left the pool: what is bought back is what was sold. So with `h` held at cost `C`, and `b` the units bought from that day on that
earlier sales are matched with (in that day's units, across a split), the pool is `h + b` units at `C + part(C, b, h)`: every share of a pool
has one average cost. A record that says just what the trades do changes no gain. 200 bought for £200, 100 sold for £300 on 1 July, a whole holding of 100 at £100 on
10 July and 100 bought for £250 on 20 July: the sale is of those bought on 20 July, a gain of £50, and the pool is 200 at £200. Its history has a line for each part.

A sale you gave with a cost of its own is matched the same way, after the day's others, so its shares leave the pool with what they cost there;
only its own gain rests on the cost you gave.

**Corporate actions** (`matchAll`, `cashFromCost`). Nothing here is guessed from a price or a platform's words: each is a record of yours
(`cgt.json`), but for splits, which platforms print too. `C` is the pool's cost, `M` money that came with no share sold.

- **A split or a consolidation** (TCGA 1992 s127) changes the units and not `C`, and is no disposal. The new shares stand in the shoes of the old:
  they are no purchase, so a sale in the 30 days before is not matched with them (HS285, Example 3), and one on either side of the split is
  matched across it at its ratio. A bonus issue of 1 for 10 is a split of 11 for 10.
- **A split of no known ratio** (or a merger) between a sale and what was bought back in its 30 days leaves not known how many of those shares the
  sale took. So the doubt goes on to all that rests on it (`rests`): what is left of that purchase, for each later sale in reach of it and for the
  pool; and what is left of that sale, for the pool from its day on, though that is before the split. A gain, or what shares given to a spouse
  cost, that rests on any of them is not known. 1,000 bought for £2,000; 200 sold on 3 January and 400 for £730 on 6 January; split on the
  17th; 200 bought for £540 on the 22nd. One for one, the second sale is of the pool, a loss of £70. One for ten, it is of those bought back,
  a gain of £622. So neither is given.
  - A `whole` opening holding after the split settles it only when no share bought back on its day or later is in doubt. Else what rests on them is
    worked out as if the units had not changed, and is to check (`split-ratio` or `corporate-action`, with the effect `check`). Giving the split settles both.
- **A takeover or share exchange** (ss127 and 135) gives all of the old pool, after the day's sales of it, for `units` of the new share, which is there from the
  start of that day. All in shares, the new pool gets `C`. HS285, Example 6: 5,000 at £6,000 for 25,000, beside 2,000 at £8,000, are 27,000 at £14,000.
- **Money with it** (s128(3)) is small, or shares the cost: "Money for shares that were not sold", below, with what the new shares were worth as the rest.
  The new pool gets what is left of `C`. HS285, Example 7: £80,000 and shares worth £240,000 for shares that cost £60,000 put
  £60,000 × 80,000 ÷ 320,000 = £15,000 with the money, a gain of £65,000, and £45,000 with the new shares.
- **A demerger** (ss129, 130 and 192), from the start of its day, takes `part(C, value of the new, value of the new + value of the old)` to the new shares' pool, by the values
  on the first day both had a price. The units held do not change. HS285, Example 5: £2,425 over £8,000 and £650 is £2,242.77 and £182.23.
- **Money for shares that were not sold** (s122): a return of capital, on what was held at the start of the day the shares were first priced without it.
  With `R` what the rest was worth just after:
  1. **small**, `M ≤ £3,000` or `M ≤ 5% × (M + R)` (`SMALL_CASH`): `C − M`, and no disposal (s122(2));
  2. small, and more than `C`: `C` goes to £0, and `M − C` is a gain (s122(4), an election; HS285 works it so);
  3. not small: a part disposal with `part(C, M, M + R)` of the cost (s42), whether or not `M` is over `C`: HMRC takes that election only for a small one
     (CG57847). With no `R` its gain is not known, nor is any that rests on the pool after it.

  You may choose a part disposal for a small one (CG57835). That is not worked out: give the figure on the return.
- **Equalisation** (CG57705) is part of the price of units just bought, paid back: `C − M`, never a disposal and never income. It counts after the day's
  purchases and before its sales. It never takes `C` under £0: more than that is to check. If the units it was paid on were matched with a sale
  before them, it still comes off the pool.
- **To or from a spouse or civil partner** (s58). Shares you give are matched as a sale is (ss105 and 106A), at just what those shares cost: no gain and no
  loss. What they cost is said, for your partner's own records. With a sale the same day they are one disposal, and each has its part, by units, of every match. They are in no box,
  no count and no limit on proceeds (TMA 1970 s8C(3)(b)). Shares you are given are a purchase that day at what they cost your partner, so a sale in the 30 days before is matched with them.

Pounds are what you give, at the day's rate for a share in another currency. What was not known of the old shares' cost is not known of the new ones', and what was to check still is; the same
goes for what the old shares' lists show missing. Shares given for others there are none of have a cost that is not known. A return of capital or a demerger while shares sold before
it are bought back after it is to check: the pool that day has more than you held.

A record stands for a platform's own row of the same thing within 7 days, which would else leave the holding not known (`corporate-action`). Money on
that row is a sale not worked out, in the count and the proceeds, until a record of yours within 7 days has as much (the money of a takeover can come up to 60 days after it), to the pound, or to 2% in another currency (`settledMoney`): a sale, a return of
capital, or the money on a takeover. One record is one row's money, or a few rows' together, or a few records are one row's, and each is used once; a row of no money in the same account
is the units of one of them. A record that no holding was there for has settled nothing. Money that is
not worked out leaves the cost of the shares in doubt, and of any that they have become since. A transfer between spouses stands
for a row that moved as many units for no money. A takeover or demerger stands for the new shares' arriving as bought for no money too (`arrivalsOf`), within 60 days: the fewest rows that come to as
many units as you gave, or as all records near the same rows gave of that share, with any a platform shows as the change itself, never a row of a recorded transfer from your partner. 300 given at £6,000 and 300 bought for nothing are 300 at £6,000. What is left beside them is shares given to you.
If none come to as many, yours are counted without them, to check. An opening holding you add, not all you held, of as many as one of those rows says it is shares given to you apart from the takeover: the row counts, at what you gave and on its own day, and your record not beside it. What comes after a day you said all you held on is counted as more, to check, as it can be the takeover's and late. A platform's change and its buy of as many are the same shares. **Each account's lists** ("Held against traded", below) have the new shares in place of the old, or beside them: all at the one account that had the old, or else
by how many each had, to within a share, as each is paid the odd part of one in money.

The Capital gains tab lists the year's (`corporateActions`), each with every pool it touched before and after and the rule, and a pool's own history has them for every year.

`gain = net proceeds − the cost of every part`. The 1,500 shares of HMRC's Example 3 (HS284) cost £6,280: 700 sold for £3,360
less £100 cost £6,280 × 700 ÷ 1,500 = £2,930.67, a gain of £329.33 (HMRC, in whole pounds: £329).

A sale over the pool by no more than a millionth of itself (and of a share) is of all of it: the last place a platform
rounds at.

**What is not known is never £0.** A disposal's gain is null, and so are the cost of each part of it and of the pool it
came from. A pool's cost is null while any of it is not known, in its history too: what an unknown purchase added to it,
what was sold from it since, and what it held after each. A pool with nothing left in it cost £0, and says so. A charge in
a currency with no rate is null. The year is not complete, with:

| | |
|---|---|
| `missing-cost` | more sold than was bought. Every later sale of that share from the pool rests on the same gap, and earlier ones are to check, until a `whole` opening holding. Or shares moved in from where none are recorded |
| `unknown-cost` | shares that came for no money, with no price |
| `missing-rate` | no exchange rate at all |
| `split-ratio`, `corporate-action` | the units after it are not known, until the split, the takeover, the demerger or a `whole` opening holding is given; nor what a sale before it left, when shares were bought back after it |
| `value-needed` | money over £3,000 came for shares that were not sold, and nothing says what the rest was worth |
| `identity`, `unread-trade` | a code of two shares; a sale that does not say what or how many |

Worked out, and to check:

| | |
|---|---|
| `rate-fallback`, `rate-unverified` | a rate not published for the day or the 4 before it; a platform's own that no money bears out |
| `price-gap` | a sale's price and what it brought are apart, or a charge on it is in no known money |
| `missing-disposal` | an account's list shows fewer of a share than its trades leave, or none: a sale is missing. Said of every tax year it can have been in, whether or not the year has another sale, and of each sale it can have changed ("Lists and the days they give", below) |
| `units-mismatch` | it shows more, or more were sold there than its records had: a purchase, a move in or a split is missing. On each sale from the pool since, and each whose 30 days it can have come in |
| `possible-move` | fewer at one account and as many more at another, about the same time: a move, or a sale and a purchase. On the same years and sales as those two |
| `not-covered` | a taxable account's records do not show every day of the year (so far): a sale then is in no figure. Or shares were moved to an account that is not here, while they are there |
| `window-open` | the 30 days after a sale are not up, or some taxable account's records do not show them |
| `split-not-recorded` | a split only a stored document shows, or an older export whose file is not there to look in |
| `stated-cost` | the cost you gave for a sale is over £1 more than its shares cost by the rules: the rest would count again |
| `cost-with-no-holding`, `unmatched-record` | income, or capital paid back, you gave on a day none was held; a record of yours of no share here |
| `split-ratio`, `corporate-action` | a `whole` opening holding came after it, but shares sold before it were bought back after that holding |
| `corporate-action`, `over-cost` | a return of capital or a demerger between a sale and the shares bought back; equalisation of more than the units cost |
| `platform-differs` | an account's trades and its platform's own figures are more than £1 apart |

**Lists and the days they give** (`missingBefore`). A list says what was held on a day, and not at what time.

- **All of a day's lists are read together,** before, between or after its trades, in any order that never leaves fewer
  than none. Nothing is said while some order explains them all. With more than 6 trades of the share that day, a
  list is read only as from before or after them all.
- **A sale can be hidden by such a day:** the same lists can fit with some already missing before it. That reading is
  kept until a later list settles it, or a later sale shows the shares were there.
- **When a list shows some missing,** the days run from the first reading kept that has as many missing, or fewer;
  else from the day after the last list that agreed with the records; else from the first trade. Every tax year in
  them says so.
- **When no order explains a day,** one change is said for it. For one list, it is from the end of the day. For several,
  it is the least missing before the day that explains them all, or else a sale or a purchase within the day. Where a
  missing sale explains it as well as a missing purchase of as many, the sale is said.
- **A list that agrees with the records at the end of its day** is taken to be from then. A sale missing later that
  same day is said of the days after, with that day given in words. So a list of 5 April raises no doubt about the
  tax year it ends.

- **Held against traded** (`AccountRecords.gaps`). For every share an account traded **or lists**, each list of its holdings in turn, whatever
  day it is of: `change = listed − (units its trades and your records come to) − what the list before was already apart by`. A `change` is a gap between
  the two lists, and stays one whatever a later list says: a share sold and bought back was sold.
  - The units are the account's at some time in the list's day ("Lists and the days they give", above), within half of the last
    decimal place the list prints and never more than 0.005: a whole share is never rounding.
  - A share not on a list is held at none, however much less than the account's value the list comes to: what is left can be the cash of the
    sale that is missing. The one list that is of itself only part of one is a holding's own page (`holding_detail_screenshot`, `complete: false`), or several of a
    day, which say nothing of the rest.
  - A holding on a list is a share by its codes; with none your records have, by an instrument of yours or the one share its name is near. One
    with **another ISIN, SEDOL or ticker** than a share is never it. One with **no code at all** and a name nothing here gives is the share short of just its units, when that is its
    name written another way (`likeFundName`: every word of the shorter that says which security it is, whole or cut short, in any order) and no list has both; it
    stands for one share, not for two.
  - A holding or a sale you gave says no account: it counts in the one whose lists it explains best (the least left unexplained). A sale with a cost of
    its own can be of none of them: then it takes nothing from the pool.
    That can be an account that is not here: a holding you gave is of one when it came from there, or was sold there.
  - **No account holds fewer than none.** A sale of more than an account's records had by then is a `units-mismatch`, though another of your
    accounts has enough: they were moved there, or bought there at a cost that is not in the pool. A move of more than were there brings shares
    in at a cost not known (`missing-cost`): into the pool from that day, and yours before it, until an opening holding from before it has them.
  - **A `whole` opening** starts again from what you said, and takes nothing back of what was missing before it: the lists before it are held
    against the records before it, and those after against it. What the records come to by then must be the holding you gave, but for a merger or a
    split of no known ratio since the last; fewer given is a sale missing before it.
  - **A closed account** holds nothing on its closing day.
  - **Every unit is somewhere** (`unheld`): with nothing else to say, what is left in the pool is what the accounts should hold, all told.
  - Fewer at one and as many more at another, where the days they can have gone and come are no more than 60 days apart, is a `possible-move`,
    never settled by itself: a sale at one and a purchase at the other look the same.
  - What settles one: the missing rows; the sale (`manual_disposal`), with a cost or without; the move (`account_transfer`), which changes no pool; the
    holding from before (`opening_pool`); or, for a list that was not all the account held, what it held that day (`confirmed_holding`).
- **Days not covered** (`yearGaps`, `windowGaps`), by an account's covered days (§3: its documents' periods, its rows' days, and your word in Data
  health). A year needs every taxable account's from 6 April, or its opening, to 5 April, or yesterday while it is not over, by the one rule for a
  period (`missingDays`). A sale needs every taxable account's for the 30 days after it, since a share can be bought back in any, once the calendar has
  passed them. A list of holdings with the same units is no answer to either: shares can have been bought and sold again between. An account
  closed with no closing date may have been open, and is asked for them until it has one.

**A year, account by account** (`cgtYear`). An account whose sales in the year all have a gain counts by them, and a platform's own figures
for it are only compared. One with a sale that has none, or that says nothing of what was sold, counts by its platform's figures for the
year when there are any, in place of what is known of its sales; so does one with figures and no sales here. But never by a figure of **less** gain than its
worked-out sales already come to (by more than £1): those stay counted, and `platform-differs` says so, so that a figure which leaves sales out never takes a year under the
exempt amount, or out of sight of what HMRC must be told. The accounts are added
up: a figure for one never touches another's. A share sold on one day from two of them is shared between them by units. A figure that says
nothing of which account it is of is counted only when there are no trades to have it already, and is said. All of a share sold on one day is one disposal
for box 23, a sale you gave with its own cost among them. Add the results of those sales before
putting the day's gain in box 26 or its loss in box 27. The working shows each sale's signed
contribution to that box. A platform's figure has no days of its own: in 2024/25 it is taxed as if made
from 30 October. An ISA's or a pension's figures are left out. Of the remaining figures, a dated copy
of the same statement counts once, as in Tax documents (`figuresOnce`, §11). Gains and losses are checked
separately, so a gain and a loss of the same amount both count. The Capital gains tab lists each copy left
out (`skippedCopies`). It is a note, not a check: the figures and what is left to settle stay the same.

**A year** (`cgtYearTax`), with `G` its gains, `L` its losses, `A` the exempt amount and `B` earlier years' losses:

- `net = G − L`; exempt used `= min(A, max(0, net))`; earlier losses used `= min(B, max(0, net − A))`, so they never
  waste it; `taxable = max(0, net) −` both.
- The tax is each part at its rate, down to the penny. The basic rate band your income leaves is the return's (basic
  rate limit less taxable income) for a year that has ended, else §11's estimate.
- 2024/25: what comes off goes against gains from 30 October first (24% against 20%), and the band to gains before it first (it saves 10
  points there and 6 after): the least tax there is, checked against every other split. Box 51 = that less the same taxable gains at the first rates.
- Losses carry year to year (`carryLosses`): what you gave for a year stands for what its trades show, and is used first.
  Every year from the first loss, sale, statement or return is looked at, one with nothing recorded too.
  Entries in boxes 26 and 27 take precedence over the corresponding gains and losses from records, and a nil there is none.
  A loss worked out from these figures still needs confirmation that HMRC was told of it.
- **An earlier year with a sale whose gain is not known** may have used losses from before it, or none (`cgtLosses`). That is
  a sale not worked out that no platform's figure stands for, shares redeemed or taken over for money that no record of yours has, a
  platform's figure that is counted and has no exchange rate, crypto sold, or a Yes to having sold something else (`soldApart`). Such a
  sale gained at most what it raised, `M`, each row apart (no limit for the last, nor for a sale that does not say what it raised, or is in pounds only at
  another day's rate). Losses are then carried twice: `B`, with that
  year's net gain `M` higher, and `B′`, with that year using none.
  - Only `B` is counted, in the tax too. Box 45 is empty and to check when `min(B, need) ≠ min(B′, need)`, with
    `need = max(0, net − A)`, and box 47 when `B ≠ B′`.
  - £10,000 lost in 2023/24; £30,000 sold in 2024/25 with nothing to say of what; £10,000 gained in 2025/26. `B = 0`, `B′ = £10,000`,
    `need = £7,000`: none is counted, the tax is on £7,000, and both boxes are empty. Had it raised £5,000, it used at most
    £2,000: `B = £8,000`, so box 45 is £7,000 and box 47 empty. Had it raised £3,000, it used none, and nothing is in doubt.
  - **What settles it:** its sales; what you say was left in losses at that year's end (box 47 of its return), which the Capital gains tab takes for any
    year, one with no forms here too, and which stands for what it used, for its own loss and for every year before; both its boxes 26 and 27, for its
    shares but not for what is sold apart, which goes in other boxes; or a loss you gave for that year, as a year that lost used none from before.
    What it used (box 45) is taken too, and leaves its own loss in doubt.
  - **What you say is held against the known sales** of that year and of those before it. Carried with each sale not worked out at nothing, and at `M`,
    they leave a highest and a lowest. Outside them it is to check, never complete, and which is counted depends on the years since the last whose box 47 you gave:
    - *All of their sales worked out*, with nothing to check: the lower loss, as the records show what you said to be wrong.
    - *Any of them mixed* (a sale not worked out, one that may be missing, a platform's figure, crypto, a Yes to having sold something else, or anything
      to check): what you said, as a sale that is not worked out may have lost. £13,000 gained beside a sale of £1,000 that lost £12,000 used nothing.
    - More left than the highest in the first year with any sale or loss here is yours to say. A loss only your records show may never have been told to HMRC, so less
      than that is too. The boxes are in whole pounds, so £3 either way is rounding.
  - **Boxes 26 and 27** that come to less than its records are to check in the same way, with one difference: box 26 is all gains before any loss, so when it is
    less than the gains of the sales that can be worked out, and the two boxes come to less than those sales do, the records are counted, mixed or not.
    So is a loss in them that no sale of the year shows, as it can be one from before, used already: with no sale of the year here, yours is counted, unless it
    is the first year with anything in it, or is given as a loss too. With no losses to use in any year, none of it is said. A loss you gave for a year whose known sales come to a gain, or to less of a loss, is to check too.
  - It is said only where losses were there for it to use, or its own records show one, and some could still be left. That it may have
    made a loss its records do not show is not: HMRC counts only a loss it was told of.
- An earlier year only to check (a day with no records, a platform's own figure, a change to a holding with no money on its row) goes by
  its figures, and the losses after it are to check. So are boxes 45 and 47 while this year's own gains are.

The return's own tax (§20) is on the boxes in whole pounds, gains down and losses up, so it can be a little under this.

**What is left of this year's exempt amount** (`headroom`), for each holding of known cost and price (its last holdings
snapshot or published price, the later — where a published series differs by more than 5% from a unit's value in the
last holdings it is scaled as a stand-in share class and moved by ratio, and a series that jumps more than `runWithin`
is ignored, matching §9): `left = max(0, A − net so far)`; unrealised gain = value − pool cost; the most
that could be sold inside it = `units × left ÷ gain`, at most all of it, and never a penny over; a loss that would count
now = `min(loss, max(0, net so far − A))`. A sale of it in the last 30 days is given with the day until which shares bought
back in a taxable account are matched with it. With a gain so far not known, nothing is said to be left. Days not covered yet, and sales whose 30 days are not up, are
said beside it (`check`).

**Tested** (`tests/cgt.test.ts`, `tests/cgt-reorganisations.test.ts`, `tests/cgt-corporate-actions.test.ts`, `tests/cgt-sa108.test.ts`, `tests/company-scope.test.ts`): HMRC's examples (HS284, HS285, CG51560);
each corporate action and transfer alone and with others, and as properties over any history that each penny of cost is in one sale, one transfer, one sum paid back or one pool, and that a
takeover one for one changes no gain;
each rule and its order; splits, before, between and after a sale and what is bought back, in lots, and from a stored document; every
unknown and every check; platforms' figures beside trades, account by account; lists held against trades (every list, each way a share can be named, moves,
rounding) and, as a property over any trades of two accounts, that whole records leave nothing to check and any one sale taken out is said; ISAs, pensions and
companies apart; rates by leg; joint shares; the boxes, the questions and the triggers; and as properties over any history,
that every unit and penny is somewhere once, that a sale you gave the cost of leaves the pool as any other would, that with all of it sold the gains are what came in less what went out, that the pool
is touched only when nothing nearer is left, that the order and grouping of rows change nothing, that a split told in
either side's units gives the same gains, and that with a split of no known ratio, a gain (or a spouse's cost) with nothing said against it is the
same at 1 for 10, 10 for 1, 1 for 1 and 3 for 2.
