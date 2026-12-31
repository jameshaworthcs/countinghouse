# Architecture

```
Browser (React SPA, TanStack Query)
   │  JSON over HTTP · server-sent events for live updates
   ▼
Hono server  (Node 24, tsx; 127.0.0.1:4750 live, 4760 in development)
   ├─ security: Host allow-list · CSRF (custom header + Origin) · auth gate · CSP
   ├─ AuditLog (audit.ts) ──► work area audit/<yyyy-mm>.jsonl: who did what, from where (Settings → Audit log)
   ├─ SessionLog (sessions.ts) ► every Claude run: work area sessions/<id>.json + its transcript beside its job,
   │    import or receipt (/sessions, "Agent sessions" below)
   ├─ routes/   auth · data (CRUD) · imports · proposals · analytics · records · jobs · sessions · system (SSE, git)
   ├─ Store ─────────────────► data/*.json(l)  (atomic writes, validation, quarantine, file watcher)
   │    └─ 'change' events ──► AuditLog, then GitCommitter ──► git commit -- data/   (debounced, pathspec-limited, main only)
   ├─ records.ts: the validated write path for assumptions, research, insights, context, instruments,
   │    the capture list
   │    (in-app jobs · POST /api/records · npm run records)
   ├─ JobRunner (agents/) ───► claude CLI, locked down, one job at a time; state in the work area
   │    ├─ research-instrument · research-provider · refresh-assumptions   (web tools, public inputs)
   │    └─ insights-after-import · monthly-review · interpret-note · label-imports   (the owner's data, no web)
   ├─ ProposalService ───────► proposed fixes: an agent (token or job) proposes, you apply or dismiss
   │    (pending in the work area; decided → data/proposals/, with what they changed; one the
   │    data comes to say all of closes by itself as already done)
   ├─ ImportService (queue) ─► work area .work/<data-dir>/   (uploads + drafts, never committed)
   │    ├─ detect → csv profiles (and spreadsheets' first table) · ofx · qif · santander-txt   (deterministic, local)
   │    ├─ spreadsheets that are not a list of payments (timesheets) → every sheet as text → Claude
   │    ├─ images: capture date (EXIF/filename/mtime), tiling of long screenshots
   │    ├─ engines: claude-cli · claude-api · ocr (tesseract/pdftotext)
   │    ├─ normalise → buildDraft (match accounts, categorise, dedup and what it adds to a recorded payment, transfers)
   │    └─ commitDraft → Store (+ document archived, import record written)
   │    └─ read a stored document again → compare with what was recorded → apply what you choose
   ├─ InboxWatcher: inbox/ → ImportService
   ├─ LiveFeedService (feeds/, optional) ─► Trading 212's API ─► work area feeds/<feed>/<yyyy-mm>.jsonl
   │    (only with its key in .env; read-only; 'feed' events; about hourly a reading → Store as a valuation;
   │     the latest stands for today's value: feeds/live.ts)
   ├─ MarketDataService (feeds/, opt-in) ─► public rates and prices, by code ─► research.jsonl
   └─ Analytics (cached per store version)
        BalanceEngine · Coverage · estate · cashflow · spending (+ computed signals) · recurring · budgets · goals · pay
        · set aside (earmarks: only with earmarks.json)
        · earned pay (timesheets → payslips → bank, owed pay pending beside the estate)
        params (per account and fund, from assumptions, research and statements) · model (pure
        projection, bands, retirement, fee drag) · projections · investments · allowances
        selfassessment · monthly · capture list · health (+coverage, FSCS)
```

Code and data live in two repositories (docs/SELF_HOSTING.md, "The layout"): this one, the code,
and a private **data repository** of your own (`npm run init-data`) holding `data/`, the work area
(`.work/`) and the inbox, with no remote. The server finds them through `FINANCE_DATA_DIR`,
`FINANCE_WORK_DIR` and `FINANCE_INBOX_DIR` (`src/server/config.ts`); in production the data
directory must be named. Development and the demo use generated data in the code checkout,
gitignored. `src/server/datarepo.ts` makes a data repository and warns when it has a remote.

Source layout:

| Path | What lives there |
|---|---|
| `src/shared/` | Isomorphic code: schemas (`schema.ts`), the fixed lists they are built on, with no Zod in them, for the web app (`enums.ts`), the table of model tasks (`task-table.ts`), money, dates, UK rules, account-type metadata, categories, merchants, categoriser, who a payment is with when a person and what it looks like (`people.ts`), which payments an agreement schedules (`agreements.ts`), an account's terms as a reading gives them (`terms.ts`), reconciliation, what a document adds to a recorded payment (`detail.ts`), identifiers kept out of the data (`privacy.ts`), a trade in its parts read from its row (`trades.ts`), which way each amount in a CSV's money out and money in columns went (`csv-sides.ts`), which of its rows moved no money (`csv-status.ts`) and the order of its rows (`order.ts`), your share of a joint account (`ownership.ts`), which shares a sale is of, the tax on a year's gains and its dated rates (`cgt.ts`), Planning Lab pure engines (`planning-lab/`), API types |
| `src/server/` | Store, git, auth, security, migrations, enrichment, routes, app composition; `employments.ts` matches a document's employer to one of your jobs |
| `src/server/ingest/` | Everything from bytes to committed records; `govuk.ts` reads HMRC's gov.uk pages and its P60, P45 and SA302 forms, `payslips.ts` known payslip layouts and `ii-pdf.ts` interactive investor's transactions from their text, on this machine; `bundle.ts` gives the first two one form at a time when a PDF has several; `pdf-grounding.ts` looks what a model read up in a PDF's own text, and `pdf-pages.ts` gives its pages as pictures; `investment-csv.ts` reads platforms' lists of trades, and `pension-csv.ts` a pension or fund provider's trade histories and contribution summaries; `schedules.ts` drafts a document's schedules of payments as agreements (and student finance's as its student loan's movements) |
| `src/server/analytics/` | Read-only computations over the store; `company-accounts.ts` is a company's own accounts on their own ("Company accounts", below); `model.ts` is pure (no store access); `sources.ts` decides which document's figure counts when several state one job's year; `taxreturn.ts` is a year's Self Assessment return box by box, worked out by `shared/taxcalc.ts` on the forms of `shared/saforms.ts`; `cgt.ts` is Capital Gains Tax from the trades of your taxable accounts (every pool and disposal, a year's working, its SA108 boxes, what is left of the exempt amount), matched by `shared/cgt.ts` and served at `/api/cgt`, with `cgt-holdings.ts` holding those trades against every list of what each account held, and the days its records show, to find a sale that is in none of them; the splits older imports left out it reads from the documents they kept, `ingest/archived-splits.ts`; `payslips.ts` reads payslips in full (their year to date, gaps, employer costs); `taxdocuments.ts` is Settings → Tax documents; `companies.ts` is your shares in companies; `director-loan.ts` is a director's loan's movements, worked out from the payments you mark (or, once the company keeps books here, from its ledger), and its warnings; `ledger.ts` is a company's general ledger, worked out from its rows, your rows with it, its journals and book rules, with what each period's end works out (depreciation, disposals, prepayments and accruals) ("A company's books", below); `period-accounts.ts` is a company's accounts for one accounting period from that ledger (trial balance, profit and loss, balance sheet exact and in whole pounds, register, loan, bank reconciliation, what stops it being ready); `vat-return.ts` is a company's VAT returns from that ledger (the boxes and their working, returns filed against them, errors, penalty points, thresholds); `corporation-tax.ts` is a company's Corporation Tax computations from that ledger and its period accounts (the accounts' profit shared out to each CT period, adjustments, pre-trading expenditure, capital allowances, losses, the tax by financial year, the CT600's boxes of `shared/ct600.ts`, the arithmetic in `shared/corporation-tax.ts`); `accounts-filing.ts` is a company's micro-entity accounts as it files them at Companies House, from its period accounts and what the owner confirms (the balance sheet in the form's order, the notes, the statements, eligibility by size, what must be done first, the book value of the owner's shares to offer; the pure rules in `shared/accounts-filing.ts`); `arrangements.ts` checks what employers set up to pay into your pensions; `payroll-pensions.ts` pairs a pension's rows with the payslips whose money they are; `agreements.ts` checks an agreement's schedule against your payments; `terms.ts` is an account's terms over time and what ends soon; `queue.ts` is the To categorise page (people's payments and cash and cheques paid in, rules your decisions point to, what's left by payee, the categories the app guessed); `month.ts` is a month's figures, for the Overview's month card and the month in review's digest alike; `worth-change.ts` is why the total changed over a period, in parts that add up to it (served at `/api/estate/change`); `prices.ts` is published prices and what they say an account of investments was worth between its valuations (its holdings path, or a price index); `fx.ts` is exchange rates by day and every amount turned into pounds ("Exchange rates and joint accounts", below); `attribution.ts` splits a foreign investment's gain between its own price and exchange rates |
| `src/server/agents/` | Agent jobs: the CLI runner, job kinds and prompts, the digest, the queue |
| `src/server/models/` | Unified model provider layer: `ModelRegistry`, `ModelRuntime` (destination consent + capability gateway), CLI env hygiene (`env.ts`), canonical transcript emitters (`transcript.ts`), declarative provider config (`config.ts`), and protocol drivers (`drivers/inference.ts`, `claude-cli.ts`, `anthropic.ts`, `acp.ts`, `openai-compat.ts`) |
| `src/server/records.ts` | The validated write path for agent-maintained records |
| `src/server/bodylimit.ts` | How much of a request's body is read, counted as it arrives: nothing before sign-in but the sign-in itself |
| `src/server/audit.ts` | The audit log: who is acting (carried through async work), the request middleware, the hash-chained log, search and the chain check; `auditdiff.ts` says what a write changed, record by record |
| `src/server/sessions.ts` | Agent sessions: each run's record and transcript in the work area, their caps and retention; `sessionviews.ts` lists them (with earlier ones and agents with tokens) and says what each produced |
| `src/server/proposals.ts` | Fixes agents propose to your data, checked against it and applied only by you ([AGENTS.md §5](AGENTS.md)) |
| `src/server/routes/company-books.ts` | A company's own records and deadlines (`shared/company-books.ts`), its general ledger, its accounts for a period, its VAT and Corporation Tax, and its accounts as it files them, served apart from every personal route ("A company's books", below) |
| `src/web/` | The React app: `pages/`, `components/` (UI kit, charts), `lib/` (API client, prefs, data context) |
| `scripts/` | Demo data, import CLI, records CLI, validate, schema export, screenshots (demo data only), set-password, deploy, `init-data` (a new data repository); the leak guard (`leak-guard.ts`, `leak-guard/`) and its git hooks (`hooks-install.ts`) keep personal data out of the repository ([LEAK_GUARD.md](LEAK_GUARD.md)), and `fixture-anonymise.ts` turns a real import's document into a synthetic fixture; `workspace-setup.sh` readies a new worktree or clone (`t3.json` runs it) |
| `tests/` | Vitest suites + synthetic fixtures for every supported bank format |
| `deploy/` | systemd unit template and an example Caddy site block ([SELF_HOSTING.md](SELF_HOSTING.md)) |

## The layered data model

Every number can be traced back, and every derived value can be rebuilt without re-importing:

1. **Documents.** The original file under `data/documents/<yyyy>/<mm>/<sha12>-<name>`. It is
   content-addressed and immutable.
2. **Extractions.** `data/imports/<yyyy>/<import>.json` keeps the engine's full output (`raw`), the
   engine and prompt version, the reviewed draft, and the result. For deterministic parsers every
   source row is also kept verbatim on the transaction itself (`raw`).
3. **Records.** Transactions, balances, holdings, figures, HMRC's records and payslips in full, with every source field the document
   offered: time, bank id, type, reference, merchant details, bank category, FX, fees, running
   balance, plus open-ended `attributes`.
4. **Enrichment.** `payee`, `category`, `transferGroup` and `counterpartyAccountId` are
   recomputable by `enrich()` (Settings → Rules → *Preview re-applying to history*). The owner's manual
   edits (`categorisedBy: "user"`) are never overwritten.

"Future changes without re-ingestion" follows from this:

- New derived features read existing records.
- New source fields are backfilled by a migration from `raw` or from the stored extraction.
- A better extraction prompt can be re-run on the archived document.

## Assumptions, research and insights

The equations are in [FORMULAS.md](FORMULAS.md); the rules for writing these records are in
[AGENTS.md](AGENTS.md).

- **Assumptions** (`data/assumptions.jsonl`) are append-only versions. `AssumptionSet`
  (`src/shared/assumptions.ts`) resolves a key for a target:
  - your records first, then agents', then the code fallback;
  - within each, the most specific scope wins.
- **Parameters** (`analytics/params.ts`):
  - Each account's and holding's expected return, volatility, charges and interest come with their
    source and a plain-words basis.
  - Facts (fund charges, make-up, fee schedules, current rates) come from statements and research;
    forecasts only from assumptions.
- **The model** (`analytics/model.ts`) is pure. It simulates month by month, with inflation and
  charges, and computes the p10–p90 range from exact moment recursions (with the uncertainty in
  expected returns integrated), checked against Monte Carlo in the tests.
- **Coverage** (`analytics/coverage.ts`):
  - It knows which days each account has data for, from import statement periods (an export's
    range when you gave one) and the stretches you confirmed nothing is missing from
    (`coverage.json`).
  - Averages, baselines and signals use covered time only, and every page can say what is missing.
  - One rule says which days a period is missing (`missingDays`, FORMULAS.md §3): Data health, the
    Tax year page, Self Assessment and the capture list all use it, so they never disagree.
  - Data health lists each stretch no document covers, back to the oldest tax year still open, with
    what its balances say (`BalanceEngine.evidence`). You confirm a stretch; the balances never
    cover one by themselves.
- **Exchange rates and joint accounts** (`analytics/fx.ts`, `shared/ownership.ts`; FORMULAS.md §2). Every
  figure in pounds goes through `fx.ts`:
  - `FxBook` holds each currency's rates by day, from `fx.rates` research, else the one in Settings.
    `fxBookOf(store)` works it out once until the store's research or settings change.
  - A published rate stands for 31 days after its own; past that a day takes Settings', and no old rate is
    passed off as the day's.
  - One you give for a day (`POST /api/exchange-rates`, `setOwnerRate`) is kept as `fx.rates` research too, and wins
    over any other record of that day.
  - `rowGbp`, `sumGbp` and `figureGbp` give a whole amount at its own day's rate; `myRowGbp`, `mySumGbp` and
    `myFigureGbp` your share of it on a joint account. A figure about you takes the second kind; matching a
    row to something, or money that is one person's (pay, a pension contribution), the first.
  - `joint-documents.ts` decides whether a joint account's certificate gives all of it or your share, and says
    what it cannot settle. Documents are held against payments whole and in the account's own currency, and only
    then turned into pounds and shared.
  - The balance engine gives an account's whole balance in its own currency (`value`) and your share of it in
    pounds at that day's rate (`gbp`). When a non-zero balance has no rate, the Overview names
    the missing currency and marks the affected days as incomplete. A change in estate value
    needs a sterling valuation at both ends. Zero balances need no rate.
- **Research and insights** are written by agent jobs through `records.ts`, with provenance.
  - Pages show insights in a panel labelled as Claude's inferences, apart from computed figures
    and computed signals.
  - The **Assumptions & research** page shows every assumption with its source and history, your
    overrides, funds and providers with their research, what you have told the app, and the agent
    jobs.

## Store

- Everything is loaded into memory at start-up (10 years of transactions is well under 100k rows).
- **Writes** are serialised by a mutex, validated with the Zod schemas (which also gives canonical
  key order), and written atomically (temp file + rename).
- **Invalid records are quarantined, not dropped.** A line or item that fails validation is kept
  verbatim and written back unchanged alongside valid records, and is reported under Settings →
  Data health.
- **A file that cannot be read is not written over.** When a slip makes a whole file unreadable
  (`rules.json` with a stray comma, a `profile.json` field that is not valid), a change to that file
  is refused until it is put right, so what is in it is not lost. The other files save as usual.
- **External edits** (by hand, `git checkout`, Claude Code) are detected by a recursive `fs.watch`
  plus content hashes of the app's own writes, and trigger a reload.
- Each mutation emits a `change` event, which feeds the audit log (with what it changed, record by
  record), git auto-commit and the browser's live-update stream.

## Company accounts

An account with a `companyId` is a company's own (its bank account, its card: DATA_FORMAT.md,
accounts.json). Its money is the company's, so it must never reach a personal figure. That is kept by
the store's default, not by a filter in each loop (DECISIONS 2026-11-26):

- **The store lists your data only.** `accounts`, `transactions()`, `balances()`, `holdings()`,
  `figures`, `terms()`, `coverageConfirmations`, `institutions` (a provider only a company's accounts
  are at is left out) and `transactionCount()` leave company accounts and everything of theirs out.
  Every analytic, page, check, agent digest and Ask tool is built on them, so each is personal
  without a filter of its own.
- **A lookup by id finds any record** (`account(id)`, `transaction(id)`, `transactions(accountId)`,
  `balance(id)`, `figuresOf`, `coverageConfirmationsOf`, `transactionsOf(ids)`): a lookup is not a
  total. Personal code that takes ids from elsewhere (Ask's arguments, set aside's accounts, an agent's
  proposal) checks them against your accounts, and the store refuses your records (goals,
  agreements, rules, set aside) that name a company's account, and an account changing side while
  one of them names it (`recordsNaming`). `accountsBeside(id)` and
  `transactionsBeside(id)` give the accounts or rows on the same side as one account: its own page,
  "similar payments", the import page's link candidates.
- **Infrastructure asks by name**: `allAccounts`, `allTransactions()`, `allBalances()`,
  `allHoldings()`, `allFigures`, `allCoverageConfirmations`, `allInstitutions`, and for one company
  `companyAccounts(id)`, `companyTransactions(id)`, `companyJournals(id)` and `bookRules(id)` (its book
  rules: `rules` gives your rules only). ESLint allows these only in the files listed in
  `eslint.config.js` (`SCOPE_ALLOWLIST`), each with its reason:
  - `src/server/store.ts`: defines them;
  - `src/server/enrich.ts`: tidy addresses for every row; your rows and each company's worked out
    apart; transfers paired within one side, and links across the line taken away (`separateSides`);
  - `src/server/ingest/draft.ts`: which account a document is of is for it to say, a company's too
    (by account details, providers and the rows already recorded); a row's transfer match is looked
    for on its own side only;
  - `src/server/analytics/company-accounts.ts`: each company's accounts on their own, with a balance
    engine of their own, for their page and their group on the Accounts page
    (`GET /api/company-accounts`);
  - `src/server/analytics/ledger.ts`: a company's general ledger, one company at a time, and what its
    book rules and links make of its rows; your director's loan reads its postings to the loan once the
    company keeps books here (below), the one way company data reaches a figure of yours.
  Ids a new account or provider must differ from are `accountIds()` and `institutionIds()`; a
  provider typed by name is the one already there (`institutionNamed`), even one only a company's
  accounts are at.
- **On the web**, the Accounts page lists them under their company with a badge, apart from your
  groups and in none of their totals; the import review's "Import into" lists them under their
  company; Settings → Providers lists their providers too, marked; the account form says whose an account is ("Whose it is");
  a company account's own page shows its rows (`GET /api/transactions?accounts=<id>`, named
  explicitly), balance and its own coverage grid. The Transactions page with no account chosen shows
  yours only.
- **Writes are whole-file safe.** A write is never built from a scoped list: accounts are written one
  at a time (`upsertAccount`), coverage confirmations are added and removed by id.
- **Tests only** can widen the scope (`widenScopeForTest`, refused outside Vitest and by ESLint
  outside `tests/`): the canary of `tests/company-scope.test.ts`, which calls every GET route of the
  app, read from its router, over a personal store and over the same store with a company's data
  beside it (drawn from the same words, amounts, dates and banks), and checks they answer the same.
  Its personal store has a director's loan and marked rows (below), so that is covered too.

### Money with your company, and the director's loan

The company seen from your side: what your own payments were to it (DECISIONS 2026-11-26, "A
director's loan").

- **The mark is on your row** (`Transaction.company`: paid for it, a loan, pay, a dividend;
  `shared/company.ts`), set by you on the transaction, in bulk or from To categorise, or by a
  `set_company` proposal you apply. The store checks every row a write adds or changes
  (`companyMarkProblem`: your own row, on an account that moves with its rows, in pounds, not £0,
  not linked as a transfer, not split; pay and dividends money in), so no path writes one that does
  not fit; enrichment never changes it and never links a marked row as a transfer (nor do the
  import's transfer matching, a manual link or a proposal). On a company's own row it is taken away
  (`companyRowPatch`).
- **Personal figures** leave out paid-for and loan rows wherever money is classified (`classifyFlow`
  and the category filters of pay, tax, people, cash paid in and the queue; FORMULAS.md §14), and
  the month in review shows them as money with the company (§18).
- **The director's loan** is a `director_loan` account of yours that a company names
  (`Company.directorLoanAccountId`; never `companyId`, which would make it the company's). Its rows
  are derived: `analytics/director-loan.ts` (`directorLoanMovements`, a small pure function over your
  rows) turns each marked paid-for or loan row into a movement of the negated amount, with a stable id
  (`dlm_` + the row's hex), and `BalanceEngine` reads them as the account's rows (`directorLoanRows`)
  in place of stored ones. Balances you record anchor them, so the engine's usual paths give its
  balance, gaps, staleness and chart; nothing computes its balance elsewhere and nothing is written.
  Once the company keeps its books here, the movements come from its ledger instead (`loanMovements`:
  its postings to the loan, where your marked rows, or the company rows linked to them, are posted
  once; "A company's books", below).
  Its page (`GET /api/accounts/:id`, `directorLoan`) lists the movements with their rows and the
  warnings (s455 and the beneficial loan threshold, from `shared/uk.ts`), which Data health and the
  Overview's alerts carry too.

### A company's books

The company seen from its own side: its records and deadlines, when you keep its books here
(DECISIONS 2026-11-26, "Company deadlines are served apart").

- **The record is on the company** (`Company.books`: its dates, VAT and PAYE registrations, period
  overrides and filings; DATA_FORMAT.md). Every write to it (the routes, an applied proposal) is
  built on the company as it is at that moment, under the store's lock (`Store.updateCompany`), so a
  filing recorded while a proposal applies is kept. The store refuses a write that adds a problem
  (`addedBooksProblems`: periods within the Acts' limits, filings once each and after their periods),
  as it checks a director's loan link; problems a hand edit left are listed on the company's page and
  do not block the write that fixes them.
- **Deadlines are a pure function** (`shared/company-books.ts`, `companyDeadlines`) of the books, the
  rules in `shared/uk.ts` and today (FORMULAS.md §22). Nothing is stored but what was filed.
- **Its own routes only** (`routes/company-books.ts`): `GET /api/company-books` (the companies whose
  books are kept, with what needs doing), `GET /api/company-alerts` (deadlines due within 60 days or
  overdue, across companies), `GET /api/companies/:id/books` (the record, its periods and
  deadlines), and the owner's writes (`PUT /api/companies/:id/books`, `POST` and `DELETE
  /api/companies/:id/filings`), which no token may use. `GET /api/companies`, the personal view of the
  companies you hold shares in, leaves `books` out (`companyView`), and no personal route (the
  summary, Data health, the bootstrap) carries a deadline: `tests/company-scope.test.ts` gives the
  company books with filings in its company data and lists only the company's GET routes as answering
  for the company.
- **On the web**, a nav item (the company's name, when there is one) shows only when a company has
  books, from `/api/company-books`; `/company/:id` and its tabs (`/company/:id/books`, `accounts`,
  `filing`, `vat`, `corporation-tax`, `dividends`, `ask`, `settings`) read the company's routes and its
  accounts' group from `/api/company-accounts`. The company's Overview opens with the page
  (`pages/Company.tsx`); every other tab is a file of its own (`components/Company*.tsx`), fetched when
  it is opened. The app's Overview fetches `/api/company-alerts` itself and shows them beside its own
  alerts, in the same list.
- **Agents propose** (`set_company_books`, `add_filing`; AGENTS.md §5), never over books you set.
- **Its general ledger is worked out, never stored** (`analytics/ledger.ts`, `companyLedger`; FORMULAS.md
  §22, "The general ledger"), from a small chart of accounts (`shared/ledger.ts`): its own accounts'
  rows with their codings (`Transaction.books`), your rows paid for it or lent to it, the links between
  them (`Transaction.companyLink`, on the company's row so your rows never change for it), its book
  rules (rules.json, `set.books`) and its journals (journals.jsonl), as postings in integer pence,
  debits positive, each source adding up to nothing, with the checks it raises. The store refuses a
  coding, a link, a book rule or a journal that does not fit (`codingPlace`, `codingProblems`,
  `linkUpkeep`, `journalProblems`), and keeps an index of which company rows name a row of yours, so a
  change to your row that breaks a link takes the app's own link with it and is refused for one you
  made. Enrichment codes by book rules and links exact matches (`bookRulePatches`, `autoLinkPatches`)
  after it works out transfers, for a company whose books are kept here; a company row that pairing
  makes a transfer leg loses a rule's or an agent's coding in the same write, whatever the scope. A
  proposal's checks read the books as the changes leave them (`sourceAsLeft` is a ledger source,
  `ledgerAsLeft`).
- **At each period's end the ledger works out more postings** (`periodEnd`, FORMULAS.md §22, "At a
  period's end"; the pure maths in `shared/period-end.ts` and `apportion` in `shared/money.ts`): each
  fixed asset's depreciation by whole months from its own life or the company's policy for its class
  (`books.policies`), its disposal (`asset.disposedOn`), and the parts of postings with `covers` that
  belong to other periods, carried to prepayments, accruals or deferred or accrued income and reversed
  the next day. Nothing new is stored: they are worked out like every other posting.
- **A period's accounts** (`analytics/period-accounts.ts`, `periodAccounts`; FORMULAS.md §22, "The
  period's accounts") are worked out from the ledger for one accounting period, with the company's own
  balance engine for the bank reconciliation, and served from `GET /api/companies/:id/accounts?period=`.
  The company's page has an Accounts tab for it.
- **Its VAT returns** (`analytics/vat-return.ts`, `companyVat`; FORMULAS.md §22, "VAT returns") are
  worked out from the ledger for each VAT period (`vatPeriodsOf`): the nine boxes with the postings
  behind each, what stops a return being ready to file, each return filed against the books, the errors
  on returns filed and how they may be corrected, penalty points and taxable turnover against the
  thresholds, as information. Served from `GET /api/companies/:id/vat?period=` (and as CSV with
  `format=csv`, ending with the disclaimer of `shared/disclaimers.ts`); the owner records a filing's
  corrections with `PUT /api/companies/:id/filings/:filingId/vat-corrections`, which no token may use.
  Nothing is sent to HMRC. The company's page has a VAT tab for it.
- **Its Corporation Tax** (`analytics/corporation-tax.ts`, `companyCorporationTax`; FORMULAS.md §22,
  "Corporation Tax") is worked out for each CT period (`ctPeriodsOf`), in order, from the ledger and the
  readiness of each period of account's accounts (`periodAccounts`): the profit shared out by days, the
  adjustments each code's treatment calls for, pre-trading expenditure and plant held until the trade
  starts, capital allowances and pools, losses and deficits carried forward, the tax by financial year
  with marginal relief (`shared/corporation-tax.ts`, on the dated rows of `shared/uk.ts`), and the boxes
  of the CT600 (`shared/ct600.ts`, a frozen catalogue like `shared/saforms.ts`). Served from `GET
  /api/companies/:id/corporation-tax?period=` (and as CSV with `format=csv`, ending with the disclaimer);
  nothing is stored and nothing is sent to HMRC. The company's page has a Corporation Tax tab, which
  offers the £0 payment of "Nothing to pay" in one click when the books give no tax (never by itself);
  its settings hold close investment-holding status, associated companies and the AIA shared by period,
  and figures brought forward.
- **Its accounts as it files them** (`analytics/accounts-filing.ts`, `companyFiling`; FORMULAS.md §22,
  "Filing the accounts") are worked out for one accounting period from its period accounts (the ledger
  computed once and passed on) and what the owner confirms for it (`books.employees`,
  `books.accountsNotes`, kept whoever sets the books up again, like the filings): the balance sheet in
  the order and words of Companies House's micro-entity form with the period before, each line traced
  to its codes; the notes (employees, advances to directors from the loan's postings, commitments,
  arrangements off the balance sheet); the statements; the optional accounting policies; eligibility
  by the dated size limits of `shared/uk.ts`; and what must be done before filing. Served from `GET
  /api/companies/:id/filing?period=` (and as CSV or JSON, each ending with the disclaimer). The owner
  sets what they confirm with `PUT /api/companies/:id/accounts-notes`, records the accounts as filed
  once submitted with `POST /api/companies/:id/accounts/filed` (only when ready, the lines as the books
  give them now; it locks the books), and may record the book value of their shares at the period's end
  with `POST /api/companies/:id/accounts/book-value`: the one company route that writes a figure of
  theirs (a valuation and a balance of the account carrying the shares), and only on that click. No token
  may use these. Nothing is sent to Companies House: the owner files by hand. The company's page has a
  Filing tab for it.
- **What its books were given since** is under the company's own id at `/api/company-books/:companyId`.
  Only the owner writes there; no token may:
  - `/accounts/:periodId/ixbrl` (and `/readiness`): the period's accounts as an iXBRL file, made from the
    filing sheet by `shared/ixbrl.ts` with no dependency and sent nowhere; `PUT …/approval` gives the
    approval it states;
  - `/vat/scheme`: the VAT schemes used, by date; each return follows its own period's
    (`vatSchemeOn`, `vatCountedOn`). A change here, in the settings or by a proposal that would move a
    return filed is refused until the owner confirms it (`filedVatChanges`; a refusal may say more than
    its message: `StoreError.details`);
  - `/prior-period-adjustments`: errors of earlier periods corrected by a journal in a later one, shown by
    restating (`presentedPostings`) and never by changing what was filed;
  - `/dividends`: dividends declared, each against the reserves that day less Corporation Tax not posted
    (`companyCorporationTax` on the books as they were), with its vouchers and minutes
    (`analytics/director-pack.ts`);
  - `/salary-dividend-model`: arithmetic on the figures in the request alone. It reads neither the
    company's books nor anything of yours;
  - `/ask`: questions about the company ("Company Ask", below).

  FORMULAS.md §22 has a section for each. The company's pages do not show them yet.
- **The lock** (`books.lockedThrough`, FORMULAS.md §22, "Locking"): recording a period's accounts as
  filed locks the books through its end. The store compares what a write leaves the postings on or
  before the lock with what they were (`lockedPostingsKey` over `sourceWith`, analytics/ledger.ts) in
  `updateTransactions`, `putJournal`, `deleteJournal` and `updateCompany`, and refuses one that changes
  them; enrichment, book rules and automatic links write with `locked: 'skip'`, which leaves rows dated
  within the lock (or a company's rows whole, when still needed) out of their patches. A proposal's
  changes are each tried against the lock before anything is written. Lines that drift from the filing
  stay a check, as the backstop.
- **Its own routes serve it** (`GET /api/companies/:id/ledger`, `GET /api/companies/:id/coding`), and
  the owner's writes (`PUT /api/companies/:id/rows/:txId/books` and `/link`, `POST
  /api/companies/:id/links/auto`, journals and book rules), which no token may use; an agent proposes
  (`set_books`, `link_company`, `add_journal`, `remove_journal`, `add_rule` with `books`). The company's
  page has a Books tab for them (its postings behind a toggle, a page at a time).
- **Your director's loan moves by its postings to the loan** once the company keeps books here
  (`loanMovements`, DECISIONS 2026-11-26): the one thing of yours the company's data changes, by design,
  and `tests/company-scope.test.ts` checks exactly that (nothing differs while the books say what your
  marks say; with what only the books know, every account but the loan is the same on every day, the
  loan differs by exactly that and the estate by exactly the loan; with the loan taken away from the
  company, nothing differs).

## Audit log

Git's history says what changed in `data/`; the audit log (`src/server/audit.ts`, Settings → Audit
log) says who did it, from where, and also covers what git never sees: the work area (imports
waiting for review, jobs, proposals waiting for you, tokens), sign-ins and refused requests.

- **Who.** Every entry has an actor:
  - you, signed in, with the client's address (from Caddy's `X-Forwarded-For`), the tailnet's name
    for the device and its tailnet user (`tailscale whois` on the local daemon, remembered for ten
    minutes; on in production, `FINANCE_AUDIT_DEVICES=0|1` to choose), and the browser;
  - an agent token (its id, name and scopes, and the same address details);
  - an agent job (its id, kind and what started it);
  - the app by itself (start-up upkeep, reading imports, the inbox folder, the job scheduler,
    closing proposals already done, git);
  - outside the app (the store's watcher saw a file it did not write: a hand edit, `git checkout`,
    `npm run records`);
  - not signed in (a refused request; a token that is not valid is named by its claimed id).

  The actor travels with the work through `AsyncLocalStorage`: the request middleware sets it, and a
  job run, the import queue, the inbox and the app's timers each set their own, so a write deep in
  the store knows who asked for it. Work a request started that outlives it keeps the request's
  actor but not its request id.
- **What.** Entries, by category:
  - `request`: every request that could change something (any method but GET, HEAD and OPTIONS,
    except previews and checks), refused ones too, with method, path, answer, time taken, what it
    did (`changes`) and the JSON it sent. Secrets (`password`, `token`, `secret`…) are redacted,
    NI numbers removed, account and card numbers cut to their last 4 digits, long values cut, and
    an import's draft kept only as its shape, never its contents. IBANs, UK VAT numbers and cards
    written with hyphens are cut the same way. Uploads
    are not read; the import's own entries name the file, its size and its SHA-256. What a refused
    request sent is not read or kept, only its type and size as it gave them.
  - Refusals of someone not signed in (failed sign-ins too) are listed 20 to an address in 15 minutes.
    The rest are counted, and one entry (`request.suppressed`) says how many when the 15 minutes are up
    or the app stops, so a flood cannot fill the disk.
  - `data`: each store write (`data.change`) with its files and what it changed: records added
    and removed, and each changed record's fields before → after (the first 50 records; counts
    cover the rest); a single file such as settings field by field. Also `data.external`,
    `data.migrate`, and `git.commit` naming the entries each commit holds (the commit message
    carries `Audit: #12–#14` back).
  - `auth`: signing in (password or OIDC, refused attempts with why) and out.
  - `import`, `job`, `proposal`: each change of state of an import, an agent job (with its cost,
    what it wrote, or its error) and a proposed fix.
  - `session`: each agent session's start and end (`session.start`, `session.succeeded`,
    `.failed`, `.cancelled`), with its model, cost and what it belongs to.
  - `token`: tokens made and revoked.
  - `app`: start (version, commit) and stop.
- **Kept.** Append-only JSON lines, one file per month (UTC), in the work area's `audit/`
  (a 0700 directory of 0600 files, never in `data/` or git; back it up with the rest of the work
  area). Nothing is ever trimmed.
  - Each entry is written and `fdatasync`ed before the request answers.
  - A write that fails stays queued, is retried every 5 seconds and with the next entry, and
    Settings says so.
  - A line cut off by a crash is reported, and the next entry starts on a fresh line.
- **Tamper-evident.** Each entry has a sequence number and `hash = sha256(previous hash + the
  entry)`. *Check the chain* walks the log and names any entry altered, removed or out of order.
  It shows tampering after the fact; it cannot stop someone with the files from rewriting the whole
  chain. Entries cut off the end leave a whole chain, so the check also reads every data commit's
  `Audit: #N` from git. Each names its changes' entries once, in order, after they were written: one
  missing from the log, named again later, or now another entry, means the log was cut short (or the
  work area put back from an older copy). It is said from then on, however much is written after.
- **Searched** on the server (`GET /api/audit`): any words (every field but the hash, plus the git
  commit), who, what, outcome and dates, newest first. By default one line per action: a request's
  writes are folded into its entry; *Each step separately* shows them all. `GET /api/audit/export`
  gives the same search as JSON lines, `GET /api/audit/verify` checks the chain. A token with
  `read` can read the log, like everything else. `?q=#123` finds entry 123 alone (folded or not),
  and `?about=<id>,…` keeps the entries that name one of the ids or whose job or token acted. Each
  entry read carries the agent sessions it concerns (`sessions`), and the log links to them.

## Agent sessions

Every time the app runs a model (Claude, or the local model service) is a session (`src/server/sessions.ts`), listed on its own page,
`/sessions` (*Agent sessions*). The page is linked from Settings → Agents and Agent access, from
Assumptions & research → Agent jobs, from each import's page and its *Read again* card, from a
receipt's reading, and from the audit log. A session can belong to any of these, so it has a page
and an address of its own, and links back to each.

- **What is a session.** One run of an engine, through the `claude` CLI, the Messages API or the
  local model service (engine `inference`: its request without the images, any waits, its answer
  with any reasoning, and its provenance, kept whole in the record):
  - an agent job (each kind; a job interrupted by a restart and run again is two);
  - reading an upload: the first reading, and the check by a second model when there is one, each
    a session. Reading again before review (reprocess) makes new sessions;
  - reading a stored document again, for comparison (first reading and check);
  - a run suggesting categories (named by its own id);
  - a question asked (kind `ask`: one per question in a conversation, beside it in `ask/<id>/`, or in
    `company-ask/<company>/<id>/` for one about a company);
  - reading a receipt.
  `claude --version`, which looks for the engine, is not a session. Neither is `eval/` (a
  development tool that runs outside the app).
- **Recorded as it runs.** The record (`sessions/<id>.json` in the work area) holds:
  - who started it (the audit log's actor, carried from the upload, the request or the job's
    queueing) and why;
  - its kind, the job, import or receipt it belongs to, the engine, the model asked for and the one
    that answered, effort, prompt version, tools and privacy class;
  - status, start, end, turns, tokens and cost (from the engine's result event), and any error;
  - the request that started it (`requestId`, its audit row: a job carries the one that queued
    it), the state of `data/` it ran against (the git commit, files not yet committed, the format),
    and who stopped it, if someone did;
  - for a session Claude ran because the local model could not (where Settings → Models allows
    it), the session it stood in for (`fallbackOf`) and why;
  - when it ends, the SHA-256 of its transcript (also in its audit row).
- **Its input files.** A job's scratch directory (the files it was given to read, such as the month
  in review's transactions) is kept gzipped beside the transcript, as `<sessionId>.inputs/`, under
  the same retention and total cap. It is deleted with the transcript. One session keeps up to the
  transcript cap; files over it are listed as not kept. Its page opens or downloads each.
- **The transcript** is a JSON-lines file beside what it belongs to: `jobs/<jobId>/`,
  `imports/<importId>/`, `rereads/<importId>/` or `receipts/<receiptId>/`, as `<sessionId>.jsonl`.
  Files are 0600 and directories 0700. It is never in `data/`, git or the server's log.
  - The first event is what the app sent: system prompt, prompt, output schema, tools, model,
    effort, and the files the run could read (names and sizes). For the API, it is the request as
    sent. For the local model, every text part (a spreadsheet's text too) and each image by name,
    size and page of its document.
  - Then every event the engine gave. The CLI runs with `--output-format stream-json --verbose`:
    its init, each assistant turn (text, thinking, tool calls), each tool result, the final output
    and the result with usage and cost. The API gives its content blocks as they complete, the
    final message, then a result with usage and cost. The local model gives its answer and
    reasoning, then a result with its parsed output (`structured_output`), usage and provenance.
  - The app's own steps: a job's check of the answer (`finance.check`: the problems found, and
    whether it was asked again), what it wrote (`finance.applied`: records, proposals, what is
    unresolved), a run's proposal (`finance.proposed`), waits for the local model, and a stop
    (`finance.cancelled`, who stopped it).
  - Each event is written as it arrives. A running session's page shows them live: the record is
    saved and a `session` event sent at most once a second.
  - Claude Code keeps nothing itself (`--no-session-persistence`): this file is the only
    transcript.
- **What a transcript leaves out.** It holds what Claude saw, document contents included, except:
  - a file's bytes (base64 images and PDFs), being the document itself, kept with the import;
  - account and card numbers, which keep their last 4 digits (`maskIdentifiers`, as in the audit
    log);
  - strings over 200,000 characters, which are cut, and events over 1 MB, which are left out and
    marked.
- **Capped and kept for a time.**
  - One transcript stops at 10 MB (`FINANCE_TRANSCRIPT_MAX_MB`) with a marker, but its final result
    is still written.
  - Transcripts are deleted 90 days after their session ends (`FINANCE_TRANSCRIPT_DAYS`).
  - The oldest go first while all of them together pass 1 GB (`FINANCE_TRANSCRIPTS_TOTAL_MB`).
  - A sweep runs at start-up and every 6 hours. The record stays and says when and why its
    transcript went. The newest 5,000 records are kept.
- **Before transcripts.** Sessions that ran before the app first kept them (`sessions/since`) are
  listed from what their job, import, re-reading or receipt recorded: model, prompt version, timing
  and cost (an earlier import's two readings are one row, with their cost together). Their page
  shows that record as it is and says plainly that no transcript was kept. None is ever
  reconstructed.
- **Agents with your tokens** run outside the app, so the app sees only their requests. The token
  use log is split into stretches of activity (a gap of 30 minutes ends one), each listed with its
  requests, how many changed something or were refused, and its audit rows. They have no transcript.
- **What it produced**, linked to where each thing lives:
  - a job: the records it wrote (research, assumptions, insights, instruments, what you told the
    app), the proposals it made, the note it read, the imports it named, its summary or error;
  - a reading: the import, its extraction (kept, or stored beside it as the other reading, or
    replaced by a later reading), the check, the draft, and what was committed;
  - a re-reading: the comparison;
  - a receipt: the lines it read, a proposed split.
- **Stop.** A running session's page has Stop (signed in; no token may). The session's signal
  reaches its engine: the CLI's process is ended, the API's stream and the local model's request
  are aborted. It ends `cancelled`, nothing it would have produced is applied, its transcript is
  kept, and a job's session cancels its job. The audit log records the stop (`session.cancel`, in
  the request's row) with who did it.
- **The page.** Besides the record and transcript: its output as returned (whichever engine), the
  local model's answer and reasoning, its timings (reading the prompt and writing, with tokens per
  second), the request that started it, the session it stood in for or that took it over, the data
  it ran on, the transcript's hash and its input files.
- **Audit log.** A session's start and end are entries of their own (category `session`, with
  model, cost and outcome, the request that started it, and the end's transcript hash: the log is
  hash-chained and the transcript is not, so an edited or cut transcript shows, even after it has
  been deleted). A session's page lists those, and its job's, import's, receipt's or
  token's rows (`about`); each opens in Settings → Audit log. The log, in turn, links every entry
  that concerns a session (by its id, its job, import or receipt) to that session.
- **API.** `GET /api/sessions` (the list, and how transcripts are kept), `GET /api/sessions/:id`
  (one, with what it produced, its audit rows and related sessions), `GET
  /api/sessions/:id/transcript?from=<n>` (events from the nth, for a page following a run), `GET
  /api/sessions/:id/inputs/<name>` (an input file, `?download=1` to save it), `POST
  /api/sessions/:id/stop`, `GET /api/sessions/totals`, `GET /api/sessions/search?q=`. A token
  with `read` can read them, like everything else.
- **Totals and search.** The page's Totals card counts sessions by month, kind of work and engine:
  how many, failed and stopped, tokens, what Claude reported at API prices (on the plan an estimate,
  on the API the charge) and the local model's time (its prompt and generation timings). Search
  can look inside the transcripts too: on the server, newest first, every word must appear, within
  5 seconds and 300 MB (it says when it stopped early), with a snippet of where it matched.

## Ask

Questions about your money, asked on the Ask page (`src/server/ask.ts`, `ask-tools.ts`; DECISIONS
2026-10-05). Each conversation has a page of its own, `/ask/:id`.

- **Kept** in the work area, `ask/<conversationId>.json` (0600), never in `data/`: an answer is an
  inference. Its saves are made one after another, each of the conversation as it then is, and an answer is
  on disk before it is shown as done. A conversation goes 90 days after its last question (the transcripts' retention).
  Delete only takes it off the list (the owner's choice); a follow-up puts it back.
- **A question is a turn**, and each turn a session (kind `ask`) with its transcript in
  `ask/<conversationId>/`. Follow-ups wait behind the turn running, and one turn runs at a time
  across conversations (the local model has one interactive slot). Stop works on the one running,
  and takes back one waiting; the audit log records both, with who did it.
- **Step by step (prompt `ask-5`).** The model is given the accounts, categories, the last 13
  months' totals, this year to date and last year (to the same date and whole), and recent trips (`openingContext`, about 2,000 tokens, kept with the
  conversation so every turn starts from the same prefix and the local model reuses its cached
  prompt). Each step is either a call of one tool or the answer, as one flat JSON schema. The app
  runs the tool and gives back its result, cut to 12,000 characters by whole entries of its longest
  lists (`fitResult`, ask-figures.ts), with counts, totals and `byYear` over every row. At most `settings.ask.maxToolCalls` calls (8 by default; Settings → Models), then it
  must answer. A follow-up is given the earlier turns, whole while they fit in 60,000 characters,
  else their questions and answers.
- **The tools** are read-only, built by fixed rules from the app's code, with no web access:
  `find_transactions` (the Transactions page's search, plus the original currency of a payment
  abroad; totals by year when it spans more than one), `spending_by` (category, payee, month or
  account, as the Spending page counts, with what was paid and refunded; by month, whether each
  month's data is complete and totals and averages by year), `compare` (two periods, by default
  the same dates a year earlier: totals, averages, completeness, the difference, the change and the
  categories that moved most), `trips`, `month`, `balances`, `coverage` (missing days), `sum`
  (of chosen ids), and `set_aside` (the Set aside page's figures, offered only when something is set
  aside). Seven more give what a page shows (`ask-views.ts`): `investments`, `tax_year`,
  `self_assessment`, `pay`, `projection`, `commitments` (regular payments, agreements, accounts' terms) and
  `plans` (budgets and goals). Each has a `section`, a summary when none is given, and is offered only when
  it has something to give (`toolsFor`). Every tool shares one flat set of arguments, each null when not
  used, for a local model's grammar. None gives an identifier (a PAYE reference, a payroll, account or
  document number) or anything of a company's. Every sum is in integer pence (FORMULAS.md §19). The results give the totals a
  question needs, so the model has nothing left to add up. Each result links to where it can be checked: the Transactions page with the
  same filters (which takes `currency` too), or the page it came from.
- **The answer**: its text, figures with the step each is from, confidence, caveats, and whether
  it could not answer. A figure is marked computed when each number in it is a typed value of that
  step's result (its kind, currency, sign and amount; never digits of a date or an id: `markFigures`,
  FORMULAS.md §19); otherwise the page says it is the model's own, the answer's confidence is set to low
  (the model's own is kept beside it), and a caveat says why. The whole answer is labelled an
  inference.
- **What the app says itself** (`ask-labels.ts`): worked out from the tools called, never left to the
  model, and put first among the caveats (so every page that shows an answer shows it) as well as in
  `answer.labels`.
  - Once `self_assessment` has been called in a conversation, every answer from then on carries the "check
    everything yourself" disclaimer.
  - Once `projection` has been called, or when an answer uses something projected from any tool (a pension's
    pot, a goal's date, where a budget is heading), it is labelled a projection, with the assumptions it rests
    on and their values. Its words count, not only the figures it lists: a projected amount however rounded,
    or any talk of a time to come or of a pension beside a result that has one. "Your pension pot is worth
    £81,000 today" is of now, and is not labelled.
  - The page says of each figure whether the app computed it, projected it, or neither.
  - A follow-up's model is not given these back.
- **The loop** is the app's own (`runWithTools`; "The app's own tool loop", below), shared with the
  month in review and insights after imports.
- **The model** is picked per question: the local model thinking (the default, from Settings →
  Models), or not thinking, or Claude Sonnet or Opus (each step one `claude -p` call, no tools,
  in an empty directory, its prompt the conversation so far; what it looks up goes to Anthropic).
  When the local model cannot answer and Settings → Models lets Claude stand in for Ask, Claude
  starts the turn again, as a session of its own linked to the one it replaces.
- **Live.** On the local model each step is streamed (`stream: true`; the provenance comes in the
  usage chunk). The page shows what it is doing: waiting for the service and why, thinking (how
  much), the step it is writing, the tool it is running, the answer as it is written. An `ask`
  event on `/api/events` tells the page, at most once a second.
- **The input.** Enter sends, Shift+Enter starts a new line. Options: the model, a period and
  accounts (the tools' defaults when the model gives none). Suggested questions are built from the
  data by fixed rules (the latest trip, a currency used abroad, the last complete month), with no
  model. The local model's state (`/health`: ready, loading, its GPU lent out until when) is shown.
- **"This is wrong"**, with a note and who said so, is kept with the turn. An agent token with the
  `records` scope may mark one too (it changes no data). `GET /api/ask/feedback` lists them: a new
  prompt version must answer them at least as well before it ships. `npm run ask:eval` asks them
  again on the current prompt, over this checkout's `data/` in a throwaway work area (the live app
  untouched), and shows the old answer, why it was wrong and the new one.
- **API.** `GET /api/ask` (conversations, suggestions, models, the service's state), `POST
  /api/ask` (start), `GET /api/ask/:id`, `POST /api/ask/:id/turns` (a follow-up), `POST
  /api/ask/:id/cancel` (`turnId` for one waiting), `POST /api/ask/:id/turns/:turnId/feedback`,
  `DELETE /api/ask/:id` (hide). Only the owner asks, signed in; a token can read.

## Company Ask

Questions about one company whose books are kept here (`src/server/company-ask.ts`,
`company-ask-tools.ts`), answered from those books and nothing else. It is Ask's shape (turns, steps,
figures marked computed, one question at a time, an answer labelled an inference) with nothing of Ask's
that holds data, so neither can reach the other's.

- **The scope is all its tools are given** (`companyScope`): a ledger source over one company. Asked for
  another company, an account of yours, or a payment its books do not hold, it has none. The company's
  record loses what is about you: your shares and their value, your job, your loan account, your notes.
  A row of yours the books do hold (paid for the company, or lent to it) is given as an amount on a day,
  "Paid by the director for the company" or "Money between the director and the company", never in your
  words. Results name no shareholder or director.
- **Seven read-only tools**: `company_summary`, `company_ledger`, `company_vat`, `company_ct`,
  `company_accounts`, `company_director_loan` and `company_transactions` (FORMULAS.md §22, "Questions
  about a company"). None takes a company as an argument. Figures are checked against their results by
  `company-ask-figures.ts`, the answer's words too. The loop refuses Ask's tools here and these in
  Ask (`HOST_TOOLS`, `checkHostTools`), before anything is sent.
- **Kept apart**: conversations in the work area at `company-ask/<company>/<conversationId>.json` (0600),
  transcripts beside them, for the same 90 days. A conversation is found only through its own company.
  Each question is a session (kind `ask`, with `companyId`) titled with the company, never the question.
- **A task of its own** (`company-ask` in Settings → Models), so its model, its fallback and what may be
  sent where are decided apart from Ask's. It is personal data: never the web, and an outside provider
  only where its destination is approved.
- **Proved both ways** (`tests/company-ask.test.ts`, `tests/company-scope.test.ts`): with words and
  amounts found nowhere else in your data and in two companies', a question about one company is shown
  nothing of yours or the other's, by any tool, in anything sent or kept; its answers are the same with
  and without your data in the store; and a question about your money is shown nothing of a company's.
  Canaries take each scope away (`widenScopeForTest`, refused outside tests) and check that the same
  search then finds the leak.
- **API**, all under `/api/company-books/:companyId/ask`: `GET` (conversations, models), `POST` (start, or
  a follow-up with `conversationId`; 202), `GET /:conversationId`, `POST /:conversationId/cancel`
  (`turnId` for one waiting), `DELETE /:conversationId` (hide). Only the owner asks, signed in; a token
  can read. The company's Ask tab (`components/CompanyAskTab.tsx`) is its page and calls these routes
  alone; `/company/:id/ask#<conversation>` opens one. There is no live event: the page reads the
  conversation again until its last turn is finished, and stops once it is not there or cannot be read.
  Privacy mode hides the whole of what was asked and said there, as on the Ask page, not only amounts.

## Models per task

Every piece of model work is a task in `src/shared/task-table.ts` (DECISIONS 2026-10-04): what it needs
(images, the web, tools, reasoning), whose data it sees, which engines may run it, its default
engine and model, the priority it asks the local model service for, and how long a run may take.
Settings → Models (`settings.models.tasks`) overrides it per task, and `resolveTask` keeps only what
the task allows.

| Task | Default | Priority | Why |
|---|---|---|---|
| Read documents (`read-document`), and read them again | local `vision-extract`; NS&I's documents by Claude (CLI), Sonnet | batch | 99.3% of fields on the evaluation set, every wrong figure marked as a disagreement (DECISIONS 2026-10-05); NS&I's screens read poorly |
| Check a reading (`check-reading`) | local `vision-extract`, thinking (Claude, Opus, for a document Claude read) | batch | as above |
| Read receipts (`read-receipt`) | local `vision-extract` | batch | a proposal you accept; not measured on receipts |
| Name imports, understand notes (`label-imports`, `interpret-note`) | local `fast-chat` | batch, normal | short answers |
| Suggest categories (`suggest-categories`) | local `fast-chat`; an outside provider only when you allow it for this task | batch | one payment description per request, as a proposal |
| Suggest set-aside decisions (`suggest-earmarks`) | local `fast-chat`, thinking; an outside provider only when you allow it for this task | normal | one payment to check per request, as a proposal; shown in Settings → Models only when something is set aside |
| Answer questions (`ask`) | local `fast-chat`, thinking | interactive | someone is waiting |
| Answer questions about a company (`company-ask`) | local `fast-chat`, thinking | interactive | as above; decided apart from Ask's, and not evaluated yet |
| Month in review, insights after imports | Claude (CLI), Opus | batch | Claude until another passes the evaluation (AGENTS.md, "Evaluations"); any provider that answers in a schema can be picked, and reads with the app's own tools |
| Research (funds, providers, assumptions) | Claude (CLI), Opus | — | they need the web, which the local model does not have |

- **The local model service** (`src/server/inference.ts`) is a model service on a machine of your
  own (an OpenAI-compatible API), reached over your private network at
  `INFERENCE_BASE_URL` with finance's own key (`INFERENCE_API_KEY`), both in `.env`. It keeps no
  prompt or output. Settings → Models shows its state from `/health` (each alias, and who holds the
  GPU); `engines.ts` lists it beside Claude and OCR with `external: false`.
- **One batch or normal request of finance's at a time**: the service runs them in one slot, so a
  second would only spend its queue wait. An interactive one (a question) has a slot of its own.
- **Waits, failures and Claude:** a request the service cannot take (503, 502, 429) is retried
  after the wait it gives (`Retry-After` points past a GPU lease), for up to 12 hours
  (`INFERENCE_WAIT_MINUTES`; 10 minutes for a question), then the work fails as unavailable. Any
  other refusal, output cut off, or output outside the schema fails at once. A task falls back to
  Claude only when its switch in Settings → Models is on (off by default), since that sends what
  it sees to Anthropic.
- **Aliases:** `vision-extract` reads images; `fast-chat` and `classify-small` answer text. The
  bake-off aliases `chat-q8` and `chat-9b` can be chosen as experiments: loading one swaps the GPU
  (its first answer takes 2–3 minutes, and it holds the card for at least 10). `embed` and
  `rerank` are not used yet.
- **Thinking** is off except for the check of a reading and a question: it helps there, and on a
  first reading it is slower and worse (the service's BENCH, "M2"). Any provider whose
  `capabilities.reasoning` is `toggle` has the switch; one with `effort` has that instead (`reasoningOf`).
- **Provenance:** everything a local model produces keeps the service's record of it beside
  `model` (request id, alias, model sha256, system fingerprint, seed, thinking, schema check):
  `extraction.inference`, `verification.firstInference/secondInference`, a receipt's
  `reading.inference`, a record's `provenance.inference` with `provenance.engine: "inference"`.
  Its session keeps the whole object. Local work has no `costUsd` and does not count against the
  agents' budget.
- **Multi-provider runtime (`src/server/models/`):** all five model call sites (document reading
  and checking, receipt reading, agent jobs, Ask, and category/earmark suggestions) execute through
  `ModelRuntime` over `ModelRegistry`. Built-in providers are `inference`, `claude-cli`,
  `claude-api`, and `antigravity` (ACP stdio); additional OpenAI-compatible, Anthropic-compatible,
  or ACP providers can be declared in `FINANCE_PROVIDERS_FILE` (outside `data/`, referencing API
  keys by env var name only, with locality derived strictly from the URL). Every personal call
  requires the provider's destination to be approved in `settings.models.allowedDestinations`
  (local providers are always approved; external destinations fail closed). Format v12 opens engine
  identifiers across persisted schemas and replaces boolean fallbacks / `claudeFor` with structured
  `fallback: { engine, model, effort }` targets and `overrides: [{ institutions, engine, model }]`.
  What a provider declares decides what it is offered and what is recorded: thinking or effort, the
  tools it is given, what its session says, and which other providers can stand in for it
  (`fallbackTargetFor`: any other that fits the task, for any primary). An older yes/no fallback means
  Claude, for a local primary only. The stand-in is the one the settings have when it would run
  (`fallbackChoiceOf`), for a job, a receipt, an import and a question alike: cleared or changed to none
  while the first model worked, nothing stands in. Its destination is checked then too. Not chosen, or not
  approved, the first failure stands and nothing is sent.
- **Suggestions stay local unless you say otherwise.** Suggesting categories and set-aside decisions
  (`localByDefault` in `src/shared/task-table.ts`) reads many payments at once, so an outside provider needs
  two things: `allowExternal: true` on that very task (`settings.models.tasks`; not set: no), and its
  destination approved for personal data, as for any task. Both are asked again before every question
  (`ModelRuntime.assertAuthorized`). Without the first, one picked as the task's provider is refused
  with the reason, in Settings and when it would run; one picked to stand in gets nothing, and the run
  says why it stopped, whichever of the two was missing. Giving the task back to this machine while an
  outside provider works on it stops that at its next question. The local model never quietly takes the
  place of one you picked. A proposal names the provider and model that suggested it.

### The app's own tool loop

A model needs tools to answer a question or review a month, and most providers here have none that may
see your data. The app runs its own for them (`src/server/models/tool-loop.ts`, called through
`ModelRuntime.runWithTools`). The model is sent no tool: at each step it gives one structured answer,
which either names one of the app's tools and its arguments or is the final answer. The app runs the
tool on this machine and gives back the result as the next message.

- **Who runs on it.** A question (Ask's nine tools, above), on every provider. The month in review and
  insights after imports (three tools over the files the job wrote; AGENTS.md §7), on any provider with
  no file tools of its own: the local service, an OpenAI-compatible or Anthropic API, an ACP agent with
  its tools off. The claude CLI has file tools confined to the job's directory, and keeps them.
- **Which providers can.** One that answers in a schema says so with `capabilities.hostTools`. It says
  nothing about tools of its own (`capabilities.tools`), which stay off in such a run: an ACP agent
  still passes its canary first, and any tool it tries is refused. A task that can use the app's tools
  says so with `hostTools` (`src/shared/task-table.ts`), and only a task that sees your data can.
- **Consent, at every step.** Before each step is sent, the provider is authorised again with the
  settings as they are then. Approval taken back, a fallback cleared, or the task given to another
  provider stops an outside one at its next step with nothing more sent, and no other provider stands in
  for that.
- **Only the tools written down.** `HOST_TOOLS` lists each task's tools by name. Any other is refused
  before anything is sent, and so is one whose name says it reaches the web.
- **Limits.** The most calls, the most characters of one result (cut by whole entries of its longest
  lists, saying so) and of all of them. Past a limit the model must answer. What is wrong with a call is
  told to the model; an answer not in the form asked for is asked for once more, then the run fails.
- **The transcript** has each call, its arguments and its result as the model was given it
  (`finance.tool`), beside the model's own events. A job's ends with what all the steps came to.

## Ingestion pipeline

`POST /api/imports` (or the inbox watcher, or `npm run import`) goes through
`ImportService.create`:

1. **Hash and dedupe the file.** The SHA-256 is computed and the file is checked against committed
   and pending imports, one upload of a file at a time.
2. **Capture date.** Screenshots get a capture date (and time, when known) from EXIF/XMP, then
   the file name, then the file's modified time, with the image's size and device. An app screen's
   balance is dated then, unless a date is printed beside it.
3. **Queue.** Processing runs in a concurrency-limited queue. Each reading has its own id, and saves
   only while it is still the import's (INGESTION.md, "Changes at the same time"):
   - CSV: header signature → profile (yours first, then built-in). Unknown layouts are
     auto-mapped when confident, otherwise marked `needs_mapping`.
   - OFX/QFX, QIF, Santander TXT: dedicated parsers.
   - A PDF that is one of HMRC's gov.uk pages, or a payslip in a layout known here: read from its
     text on this machine (`govuk`, `payslip`), never sent to Claude (INGESTION.md, "HMRC's pages"
     and "Payslips read on this machine").
   - Other PDFs and images, with the model Settings → Models gives reading documents ("Models
     per task", below): the local model service (`inference`: page images at 150 dpi to its
     OpenAI-compatible API, on this machine), `claude-cli` (`claude -p --json-schema … --tools
     Read --safe-mode`, run in an empty scratch directory), `claude-api` (Messages API with
     structured outputs and server-side refusal fallback) or `ocr` (offline).
   - The output is normalised (money to pence precision, dates repaired) into an `Extraction`.
4. **Build the draft.**
   - Each extracted account is matched to one of yours by last 4 digits, provider, type and name
     (an account you dropped the file onto wins). A scrolled screen that names no account takes
     the one a screenshot taken and uploaded with it shows, when nothing on it disagrees.
   - Each row is categorised: your rules, then own-account transfers, then wrapper flows, then a
     payment one of your agreements schedules, then a card's own repayments and money from an
     investment platform, then the UK merchant list, then pay (your payroll number, or the name
     the bank gives a job's pay), then the bank's category, then Claude's suggestion, then a
     card's refunds (INGESTION.md, "Categorisation").
   - Duplicates are found by bank id, then exact multiset match, then fuzzy match.
   - Opposite-amount rows in your other accounts are proposed as the other leg of a transfer.
   - Investment app screens are read as the part of the account they show: an activity list's
     running balance is its cash, a fund's own page is one holding (INGESTION.md).
   - The balance date and its provenance are resolved.
   - Tax figures (P60, interest certificates…) are matched to accounts and deduplicated.
   - Pay figures and HMRC's records are matched to your jobs (`employments.ts`: PAYE reference,
     payroll number, a name only one job has, HMRC's record of the payment), else a new job is
     proposed.
5. **Review.** The UI edits the draft; reconciliation runs live in the browser.
6. **Commit.** One import at a time: `commitDraft` builds and validates everything first, then writes.
   - It creates accounts and institutions, unless another import set the same account up since.
   - It assigns stable ids: a content hash plus occurrence, including the import id, so retrying
     a failed commit adds nothing twice.
   - It links transfers on both legs (equal amounts only, one in and one out), and writes balances, holdings and figures. Holdings of one
     account and day, from several screens, merge into one snapshot.
   - It writes each account's terms for the day (`terms.jsonl`: its rates, limit and a card's
     minimum payment), whether or not the balance is recorded, unless the same terms are there.
   - It sets up the jobs the draft proposed, teaches existing ones what the document said about
     them (each payslip's payroll number and every name it prints, a group's too), and writes
     HMRC's records under their jobs.
   - It archives the document and writes the import record, including the account each section
     went to, which gives coverage.
   - The result is a single git commit.

   Pending rows are shown but not recorded unless you include them: the settled row arrives with
   the next statement.

"Commit all ready" commits only drafts with:

- every account matched to an existing one;
- no new job to set up;
- no possible duplicates;
- a known balance date;
- reconciling balances;
- extraction confidence that isn't low (not offline OCR);
- something new to add. An import that adds nothing new (INGESTION.md, "Nothing new") is dismissed
  instead: its document is filed and nothing is recorded.

## Reporting periods

Cash flow, spending, estate history and projection history accept calendar dates in `YYYY-MM-DD`
format from 1900 to 2199 inclusive. The start date must be on or before the end date.
Projection history uses `pastFrom` and `pastTo`, with `from` and `to` as alternatives.
Budgets and monthly reports take a month in `YYYY-MM` format. Pay, allowances, tax documents and Self Assessment accept a tax year
such as `2025/26`, `2025-26`, `2025-2026` or `2025`. Both years must fall within 1900 to 2199.
Omit a parameter for the default period. Invalid periods return HTTP 400.

## Balance engine

Per account:

- **Ledger mode** (bank, savings, cards, loans, cash ISA). Anchors are statement or screenshot
  balances and end-of-day running balances. `balance(D)` = nearest anchor ± the sum of
  transactions in between, using prefix sums and binary search.
- **Market mode** (investments, pensions, property). Anchors are valuations; between them, only
  external flows (contributions, relief, bonus, withdrawals, transfers) move the value.
  - Shortly before the first valuation, the value is rolled back from it.
  - Further back, the estimate is contributions plus linearly accrued growth, flagged as
    estimated.
- **Gaps** are consecutive usable anchors that transactions don't explain, usually a missing
  statement: the strong ones, and each screenshot or mid-day balance that adds up exactly. They
  are surfaced in Data health.

The estate value on a date is the sum of included accounts, converted to GBP (manual FX rates). A
company's own account is never one ("Company accounts", above). A director's loan account's rows are
not stored: the engine reads the movements `analytics/director-loan.ts` works out from your marked
payments ("Money with your company, and the director's loan", above).
Groups are assigned by the sign of the balance, so an overdrawn current account counts as a debt
and a card in credit counts as cash.

## Live feeds

Optional, and off unless its key is set in `.env` (docs/SELF_HOSTING.md, "Trading 212 live feed").

- **A feed is a driver** (`feeds/driver.ts`, `FeedDriver`): its id, name and cadence, `read()` a reading,
  `check()` whether it can be believed, `link()` it to an account of the app's, and, when it can,
  `readOrders()`. It only reads. `LiveFeedService` does what every feed needs: when to read, the work
  area, backing off, today's value, the events. Several can run, each for its own account.
- **Nothing a driver reads is recorded unless you review it** (`recording: 'draft'`, the default). Only a
  feed in `FEED_IDS` may be `'auto'`: Trading 212's, your one exception. Any other that says so is refused
  when the app starts, and the format has no name for its readings (`source.feed`).

Trading 212's (`trading212-driver.ts`) reads one Invest or Stocks ISA account at Trading 212 through its public
API: the account summary (value, cash, cost, gain) and the open positions, two requests a reading,
and the list of cash movements, read in full once and then at most hourly (`cash.ts`). The
figures are in [FORMULAS.md](FORMULAS.md) §9, "Live readings", and §12, "Paid in".

- **Every reading** is appended to the work area (`feeds/trading-212/<yyyy-mm>.jsonl`) with the
  checks it passed or failed (`record.ts`, `checkReading`). That is not a Store write: the browser
  is told by a `feed` event, which refreshes the feed's state and today's figures
  (`GET /api/feeds`, the Overview, Accounts, the account's page, Investments).
- **About one an hour in market hours, and the close,** are recorded (`record.ts`): a valuation
  (`kind: "feed"`, with `at`) and the day's holdings, through the Store as the feed
  (`{ type: 'app', task: 'trading-212 feed' }` in the audit log), and auto-committed like any other
  change. This is the one path that writes to `data/` without your review (docs/DECISIONS.md,
  2026-11-09): it is the provider's own figures, not a reading of a document, and a reading that
  fails the checks is never written.
- **Today's value.** `feeds/live.ts` says when the latest reading that counts stands for its
  account's value today. The routes for the Overview, Accounts, an account and Investments pass it
  to `Analytics` (`summary`, `accountSummaries`, `investments`, `accountSummary`), whose caches key
  on it; nothing else does, so agents' digests and Ask see the recorded values.
- **Cadence.** Every `watchedSeconds` (15) while a page is visible: the browser posts
  `/api/feeds/trading-212/watch` every 30 seconds while it is (not audited: it changes nothing), and
  one that finds the latest reading older than that reads at once. Otherwise every
  `backgroundMinutes` (15) on weekdays 07:00–22:00 UK time and every `quietMinutes` (180) at other
  times. `POST /api/feeds/trading-212/refresh` reads now, unless a reading was tried in the last
  5 seconds.
- **Limits and failures.** The client keeps each path to its documented rate (summary 1 per 5s,
  positions 1 per 1s, cash movements 20 a minute) and waits for `x-ratelimit-reset` when one runs
  out. Failures back off up to an hour; the audit log records when the feed starts working and when
  it fails.
- **Filled orders** (`t212-orders.ts`; `POST /api/feeds/trading-212/orders/sync`, `{since?}`, the owner's to
  ask for). They are not part of the exception: they become one import that waits for review.
  - The list is read page by page, 20 a minute at most, waiting for a rate limit to reset; all of it once
    (at most 2,000 orders a request: `more` says to ask again), then only what is new. `since` reads back to a
    day, which also finds an old order filled lately. What was read is kept in the work area (`orders.json`).
  - Orders filled whole are ticked. One called off after part of it was filled did move units, so it is in the
    import too (alone, when there is nothing else), unticked, saying how many of how many, for you to tick.
  - The import's document is a CSV in the export's columns, each order whole beside them, so its trades are
    read as any export's are (`tradeOf`). `origin: "feed"`. A row whose units, price and rate do not come to
    its cash is marked to check: the API does not say which way round a rate is, or whether the cash holds
    the charges.
  - An order recorded already, or waiting in another import, is not offered again: by its number, or, as
    Trading 212's export numbers trades its own way, as the same trade (side, fund, units, and the moment it
    was filled). An order the API gives in several fills is matched whole with the row or rows its export has
    for it, and the other way about (`ingest/split-trades.ts`). An export uploaded afterwards, and the last
    check at commit, match them the same way (INGESTION.md, "Duplicates", 3e).
  - Each recorded row is one order's. The import carries the export's numbers for the other orders of the same
    fund about its days (the `Other orders` column, `trading212.otherOrders`), so that no later check takes one
    of those rows for an order here that is only like it.
  - Nor is one you left out when you filed an import of orders (`leftOutByYou`): one it offered ticked, and you
    unticked. One the app left out itself (a duplicate, one to check, one called off part way) is no decision of
    yours, so it is offered again until something records it. Discarding the import offers all its orders again.
  - A list of trades says nothing of deposits, dividends or the account's value. So it covers no days
    (`tradesOnly`), and makes a valued account no more up to date: its last valuation still says how old it is.
- **Linking.** A reading belongs to the account `FINANCE_T212_ACCOUNT` names (an account id, or
  Trading 212's account number, of which only the last 4 digits are kept), else the open
  `trading-212` account whose last 4 digits match the account number Trading 212 gives (only those
  4 digits are kept).
- **Shown** as the account's value (labelled live, with the recorded value beside it), in the
  Overview's estate value ("Includes … live"), in Accounts and Investments, and in Settings → Live
  feeds, which also says when it is not set up.

### Public market data

`feeds/market-data.ts`: daily exchange rates and closing prices, for the figures that need them on days
no document gives one (FORMULAS.md §2, and §9, "After the last valuation"). Approved 2026-12-23.

- **Off** unless `settings.marketData.enabled` and the part's own (`fx.enabled`, `prices.enabled`) are both
  true, which only you set. Nothing is asked otherwise: the service refuses (409), and looks at the
  settings again before every request, so turning it off stops a refresh half way.
- **Only when you ask:** `POST /api/feeds/market-data/refresh` (`{only?, since?, dryRun?}`; `dryRun` lists what
  would be asked and asks for nothing). `GET /api/feeds/market-data` says what is on and how far each series goes.
  There is no schedule, and an agent's token cannot ask. Settings → Feeds & market data
  (`components/MarketData.tsx`) has a switch for each part, the button, and every code that would be sent.
- **What leaves.** A currency's code, or a fund's ISIN or ticker, and the days asked for. Codes come from
  `instruments.json` and must have a public code's shape (`publicCode`: an ISIN's check digit, a short
  ticker); a fund with none is not asked about. One function makes every request: GET, over https, to the
  provider's own hosts, with fixed headers, no cookie, no body and no redirect. `tests/market-data.test.ts`
  reads every request for anything of the owner's.
- **Providers** are an interface each. Rates: the European Central Bank's, through Frankfurter. Prices: Yahoo
  Finance's chart, which needs no key and is not a documented service, so it may stop: another
  `PriceProvider` can take its place.
- **What comes back** is checked (FORMULAS.md §9, "Public prices and rates") and recorded as `fx.rates` and
  `instrument.prices` research by the app (`setBy: "system"`, session `market-data`), through `applyRecords`.

## Web app

- React 19, React Router, TanStack Query with `keepPreviousData` (refetches never flash
  skeletons), and Tailwind v4 with CSS-variable tokens for light and dark.
- Live updates come over server-sent events (`/api/events`): a `data` event invalidates queries,
  an `import` event refreshes the import queue, and a `session` event an agent session's page.
  - The tabs open in one browser share one stream (`lib/live.ts`): the tab holding a Web Lock has it and passes events
    on over a `BroadcastChannel`. When that tab goes, the next takes over and every tab asks again for what it shows.
  - Without either (a page not on https or localhost has no locks), a tab has its own stream while it is in view.
- A page whose top part comes from a second request waits for that request's first try, so that nothing
  moves when it comes (`useFirstTry`, `lib/api.ts`: Agent sessions, an account, Settings → Models & import,
  Import). If the try fails, the page is drawn without it, and later tries never take the page away
  (`tests/web-first-try.test.ts`).
- A page that fails to show gets `RouteError` (`components/RouteError.tsx`), never React Router's
  developer error page:
  - an ended session (a 401) goes to sign-in, coming back to the same page;
  - a page bundle a deploy removed (the old hashed file is gone) reloads onto the new build, once
    per 30 seconds so a real failure can't loop;
  - anything else first checks `/api/auth/status` and goes to sign-in if signed out, and otherwise
    says so in plain words with Reload, with the error folded under "Technical details";
  - a request that can't reach the server says so, not the browser's "Failed to fetch";
  - what could not be loaded says so with "Try again" (`LoadState`), never "Loading…" for ever or "none yet", and
    figures already held stay, marked as perhaps out of date (`StaleNote`).
- Charts are hand-built SVG on `d3-scale`/`d3-shape`, following the validated data-viz palette:
  - fixed categorical order;
  - 2px lines and rounded bar ends;
  - crosshair tooltips with keyboard support;
  - a table view on every chart;
  - privacy blur on all amounts, by the size of their text.
- List tables sort by column (`useSort`/`Sorted` in `lib/sort.ts`, `SortHeader` in the UI kit,
  comparison in `src/shared/sort.ts`):
  - each click on a header goes first direction, the other, then the table's own order;
  - blanks sort last either way;
  - chart table views sort too, by raw values where given (`TableView.sortValues`);
  - Transactions sorts on the server (`GET /api/transactions?sort=<date|amount|payee|account|category>_<asc|desc>`)
    because the list is capped, and keeps the sort in the address.
  - Tables whose order is the meaning (tax breakdowns, import review, proposals, key/value lists)
    don't sort.
- **What the browser downloads** (`npm run build`). Each page is a file of its own, loaded when it is
  opened. `tests/client-bundle.test.ts` builds the app in memory and checks:
  - Zod is in none of it. `schema.ts`, `tasks.ts` and `providers.ts` give the web app types only (a lint
    rule); the lists and the task table it needs are in `enums.ts` and `task-table.ts`, which those three
    export again for the server.
  - The server sends what is built gzipped to a browser that takes it, so a demo or a site with no proxy
    in front is not three times the size. The API's answers are not compressed (`tests/web-static.test.ts`).
  - The command palette and the drawing of a proposal are not in the first load. Asking how many
    proposals wait is `lib/proposals.ts`, apart from `components/Proposals.tsx`, which draws them.
  - The import review leaves out the editors few documents need (a payslip in full, HMRC's records,
    schedules, a CSV's columns). `LazyPart` loads each when an import has one. While one is on its way, or
    if it cannot be fetched, its place says so and nothing can be committed: you have not seen it all.
- **The command palette** (`CommandPalette.tsx`, `lib/palette.ts`): ⌘K or Ctrl+K anywhere, or Search in
  the sidebar and the top bar.
  - It goes to any page, account, company, waiting import or proposal by its name, searches the
    transactions for what is typed (`/transactions?q=`), and switches privacy mode and the theme.
  - The menu and the palette share one list of places (`lib/nav.ts`): a page added to it is in both.
  - No amount or account number is ever in it, in privacy mode or out: it is given names and ids only, and
    an amount or a long number inside a name (a file's, a proposal's title) is taken out (`safeName`).
  - An open dialog keeps the key: ⌘K does nothing until it is closed.
- **For a keyboard or a screen reader** (`tests/web-access.test.ts`):
  - The first Tab stop is "Skip to the page", which moves the focus to `main` without touching the
    address, whose `#` names a part of a page or a tab.
  - Each page has a title of its own (`titleFor`, `lib/nav.ts`): the kind of page, never the name of an
    account, a company or a file, as a title is not blurred and stays in the browser's history.
  - What Tab moves to is scrolled clear of the bars that stay on screen (`index.css`): the one at the top of a
    narrow screen, and a page's actions at its foot (`data-action-bar`, `data-foot-bar`).
  - The edge of a field and of a switch that is off is `--field`, at 3:1 or better on every surface.
- **`npm run screens`** opens every page light, dark and on a 390px phone, saves a picture of each, and
  fails on a page that:
  - logs an error or never finishes loading;
  - is wider than the screen asked for, or cuts an amount off at the edge of a box;
  - leaves an amount readable in privacy mode: text, a field, a list's options, a chart's labels, a hover
    title or a name for screen readers, unless it is marked `data-public` or blurred enough for the size of
    its text (`blurHides`);
  - has an accessibility problem axe-core calls critical or serious.

  It also works the palette by keyboard, and checks that an import waits for all its editors. What it asks
  of a page is in `scripts/page-checks.ts`. It finds its pages from the data being served, so it runs on
  the sparse demo too.
- Clicking the sidebar link of the page you're on keeps its address (filters, sort) and scrolls it
  back to the top, as does any inner list marked `data-scroll-top`.
- Pages: Overview, Accounts (+ detail), Transactions (virtualised), Spending (+ To categorise), Projections, Planning,
  Investments & pensions, Tax year (Allowances, Pay, Self Assessment prep), Assumptions & research,
  Import (+ Review), Agent sessions (+ one session; the sidebar says how many are running),
  Settings, Login.
- Tax year → Pay opens a payslip in a wide panel (`PayslipPanel.tsx`, `?payslip=` in the address,
  so Back closes it): the document it was read from (`/api/documents/:id`, in a frame the CSP's
  `frame-src 'self'` allows) beside its lines, totals and year to date as read, and what reached the
  bank. ← and → step through the employer's payslips. Below 1024px the reading comes first and the
  document opens under a button or in a tab of its own (PDFs in a frame are poor on phones).
- Lists you choose rows from (Transactions, an import's rows) share one set of rules
  (`src/web/lib/selection.ts`):
  - a click or Ctrl/⌘-click ticks one row;
  - Shift-click ticks a range from it;
  - each new hold of Shift starts a group of its own, so separate groups never fill the gap
    between them;
  - Esc lets go of a selection.

## Security model

- **Network.** The server binds to `127.0.0.1`. Caddy fronts it on the tailnet (see SELF_HOSTING.md). A
  non-loopback `HOST` refuses to start without a login.
- **The hosted demo** (`FINANCE_PUBLIC_DEMO=1`, `src/server/publicdemo.ts`, [HOSTED_DEMO.md](HOSTED_DEMO.md)) is the one
  exception to that and to the auth gate, for untracked demo data only. Its guard comes before the audit log and refuses
  everything but GET and HEAD, so nothing a visitor sends writes a file.
- **Host guard.** Unknown `Host` headers get a 421 (DNS rebinding).
- **CSRF.** Mutating `/api` calls require the `x-finance-csrf: 1` header, and `Origin` must match
  `Host` (`X-Forwarded-Host` through the local proxy). The session cookie is `SameSite=Strict`.
  The demo in a codespace (`FINANCE_DEMO_CODESPACE`, untracked demo data only; SELF_HOSTING.md)
  also accepts the `http://localhost:<port>` Origin GitHub's port forwarding writes. The OIDC provider's
  sign-out notice is let past, by its exact path: a signed token stands in for both ("Auth", below).
- **Bodies** (`src/server/bodylimit.ts`). A body is counted as it arrives, so one sent in chunks with no
  size is held to the same limit: 16 KB to sign in, 8 MB of JSON, 64 MB for an import's draft, 256 MB for
  files. Nothing reads one before the CSRF check and the auth gate, so a signed-out caller's is never
  buffered. Over the limit is a 413.
- **After signing in** you only go to a path on this site that is not an API call (`safeNext`,
  `src/shared/next.ts`, used by the server and the sign-in page): it is parsed as a browser would, and
  control characters and backslashes are refused.
- **Auth.** One user (`FINANCE_USERNAME`), signed in one of two ways; a server uses exactly one.
  - **OIDC** (`src/server/oidc.ts`, when `FINANCE_OIDC_CLIENT_ID` is set, with the provider's
    `FINANCE_OIDC_ISSUER`; `FINANCE_OIDC_NAME` is what the sign-in page calls it):
    - authorization code flow with PKCE (S256), state and nonce, through `openid-client`;
    - the ID token is checked against the provider's JWKS (issuer, audience, expiry, nonce), signed
      with RS256 when the provider offers it, else the first algorithm it lists;
    - the provider may limit who reaches the client at all; the app then admits only a verified
      address on `FINANCE_OIDC_ALLOWED_EMAILS`, as `FINANCE_USERNAME`;
    - state, nonce and verifier ride in a signed, 10-minute, `SameSite=Lax` cookie scoped to
      `/api/auth/oidc` (Lax, because the callback arrives from the provider's site);
    - the callback answers with a page that moves on by meta refresh, so the Strict session cookie
      is sent with the next request (a redirect would still count as cross-site);
    - a signed-out page load is redirected to the provider by the server; `/login` stays reachable
      to explain a failed sign-in, and after signing out it waits for a click;
    - password sign-in is refused;
    - **back-channel logout** (OpenID Connect Back-Channel Logout 1.0): the provider posts a `logout_token` to
      `/api/auth/oidc/backchannel-logout` when you sign out there, and every session here from before then ends.
      The token must be signed with the provider's published keys, be for this issuer and client, have an `exp` not yet
      past (give or take a minute), carry the logout event, a `sub` or `sid` and a `jti` not used before, and have no
      `nonce`: else a 400. Only the provider's server posts there, so it needs no CSRF header and no session, and a
      cookie counts for nothing;
    - its `iat` is when you signed out, which may be days ago when the provider had to send the notice again (never
      ahead of the clock by over a minute, nor longer ago than a session can last). Sessions signed in up to 5 seconds
      after it end, and later ones go on;
    - when the provider's discovery document or keys cannot be had, or the sign-out cannot be saved, the answer is a 503
      and the `jti` is not used up, so the provider can send it again. A `jti` is remembered until its token expires;
    - who each session is at the provider (`sub`, and `sid` when the ID token has it) is kept in `oidc-sessions.json`
      in the work area (0600), so another of the provider's users signing out ends nothing here (a 200, as nothing of
      theirs is left). A missing or damaged list signs everyone out and starts again.
  - **Password** otherwise: a scrypt hash in `.env`, throttled at 10 failures per client and 50 in
    total per 15 minutes. An attempt counts from before it is checked, so many at once are held to it.
  - The session cookie is an HMAC-signed `v2.user.expiry.signed-in.generation.sig`, keyed by a secret
    plus an epoch: the password hash, or the OIDC issuer, client and allowed addresses. Changing
    either, or switching method, signs everyone out.
    - It ends after 14 days unused (carried on while it is used) and 30 days after signing in.
    - Signing out moves on the generation (`session-generation` in the work area, 0600), which ends every
      session on the server. An open event stream is told nothing more. A late notice from the provider adds a
      second line instead, the time up to which sessions of that generation are over. A lost or damaged file starts a
      later generation, so it signs people out and never back in.
  - Client IP and `https` are trusted from `X-Forwarded-*` only when the peer is loopback (Caddy).
- **Agent tokens** (`src/server/tokens.ts`; SELF_HOSTING.md, "Agent access") let an agent use the API
  without a session.
  - The owner makes them in Settings. Each has scopes and an expiry, is shown once, and is kept only
    as a SHA-256 hash in the work area.
  - A bearer token can read everything. It can change only the routes its scopes list: import
    upkeep, agent records and jobs.
  - No token can commit, dismiss or discard an import, change source facts or settings, or manage
    tokens. A request with a token ignores any cookie.
  - Every use, refused ones included, is logged in the work area.
- **Outbound calls.** Only Claude (the engine chosen), the OIDC provider when configured, the local
  model service when configured, when its key is set, Trading 212's API for the optional live
  feed (read-only; only the key goes there, and it is never logged), and, once turned on in Settings, the
  public market data's providers (a public code and days, nothing else).
- **Audit log.** Every change, sign-in and refused request, with who and from where (see "Audit
  log" above).
- **Claude CLI extraction** runs with `--tools Read`, `--restricted` (file tools confined to the
  working directory), `--safe-mode` (no hooks, plugins, MCP or CLAUDE.md),
  `--no-session-persistence`, and non-essential traffic disabled, in a scratch directory holding
  only that document. Its streamed events go to the session's transcript in the work area (see
  "Agent sessions"), with the document's bytes left out.
- **Receipts** (`src/server/receipts.ts`) are read by Claude only when Settings → Import &
  extraction → "Read receipts with the agent" is on (off by default). They run the same way: `Read`
  only, in a scratch directory holding just the receipt. The prompt carries the payment's amount,
  date and payee, and your category names. What comes back is a proposal of split lines.
- **Agent jobs** run the same way, with the tools their privacy class allows:
  - research gets WebSearch and WebFetch, with a prompt built only from public identifiers;
  - analysis gets Read of a digest in its scratch directory, or no tools. On a provider other than the
    claude CLI it gets the app's own tools instead ("The app's own tool loop", above): only the files the
    job declared, by name, never through a link or a path.
