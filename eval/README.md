# Extraction evaluation

Ask, the month in review and suggestions have evaluations of their own here (`ask-eval.ts`,
`review-eval.ts`, `suggest-eval.ts`; `npm run eval:ask`, `eval:review`, `eval:suggest`, and
`eval:status` for which models have passed): [docs/AGENTS.md](../docs/AGENTS.md), "Evaluations". The
rest of this page is about reading documents.

How well the import pipeline reads documents, measured field by field on a fixed set of synthetic
documents. Nothing here is real: names, numbers and references are invented, and the documents
imitate layouts, not any bank's branding.

```bash
npm run eval                                  # every case; PDFs and screenshots go to Claude
npm run eval -- --only pdf-amex-card          # some cases (comma-separated)
npm run eval -- --tag card-signs              # cases with a tag
npm run eval -- --set uk-documents            # the second set, in place of the first
npm run eval -- --render                      # write the documents to eval/.out/docs and stop
npm run eval -- --model sonnet --effort medium --concurrency 3 --label try-sonnet
npm run eval -- --verify-model off            # the reading model alone, without the check
npm run eval -- --everything --only png-payslip-scan,pdf-p60,pdf-barclaycard,pdf-marcus-savings   # the reader that reads everything (extract-14)
```

By default a run uses the app's own settings: Sonnet reads, and Opus checks anything the
document's arithmetic cannot confirm (docs/INGESTION.md). Each case records how it was checked.
A local run (`--engine inference`) reads and checks every document locally, NS&I's too (which the
app sends to Claude), and stops at once if a document is read by Claude: it must cost $0.

## The two sets

| Set | Documents | Run it |
|---|---|---|
| `documents` (`cases.ts`) | the first set, which every published result is of | `npm run eval` |
| `uk-documents` (`uk-documents.ts`) | UK tax, pension and foreign-currency documents, and statements that cover the same days | `npm run eval -- --set uk-documents` |

A run is of one set, so a score on one never changes what a score on the other means. The published 99.3% is of the
40 documents the first set had then; it has grown since, and all 40 are still in it. A run of the second says so in
its summary (`set`) and its file's name. No model has been run on it yet.

The second set has a consolidated tax voucher over three pages (interest, UK and foreign dividends, tax withheld,
equalisation), a P11D with three benefits, a P60, a P45, an SA302, a SIPP's statement with relief at source, a
broker's cash in dollars and euros, and four quarterly savings statements followed by the year's.

Each is written once, as the lines of its pages with the reading a right reader gives. `tests/uk-documents.test.ts`
takes the same documents from upload to what is recorded, with no model: the P60, P45 and SA302 are read by rule,
and the rest are given that reading. `tests/uk-exports.test.ts` does the same for awkward CSV, OFX, QIF and Santander
exports (`tests/fixtures/uk-exports/`), among them OFX times either side of the UK's midnight on 5 April, a QIF record
with no end mark and a QIF file with dates both ways round. Both run in `npm run check`.

## What it runs

- **The cases** are in `cases.ts`.
  - The kinds of document: CSV exports, PDF statements and phone screenshots, across current,
    card, savings, ISA, LISA, SIPP and workplace pension accounts, Premium Bonds, a P60 and an
    interest certificate.
  - The awkward ones are tagged: `multi-account`, `pending`, `refund`, `fx`, `overlap`,
    `long-screenshot`, `card-signs`, `new-account`.
  - Each case's expected result comes from the same data as its document.
- **The pipeline** is the real one. Each case (or group of cases) gets a temporary store with the
  accounts in `EVAL_ACCOUNTS`, and the file goes through `ImportService`, as an upload does:
  - detection, CSV parsing, image tiling;
  - the prompt and the logged-in `claude` CLI;
  - normalising, drafting, account matching and duplicate detection.
- **Groups** share a store: each document is committed before the next. This checks that an
  overlapping statement or screenshot is recognised as already imported.
- **Groups uploaded together** (`together`) are what a phone sends: every file is uploaded at
  once, read side by side and judged together, and none is committed. This checks screenshots that
  lean on each other: the account a scrolled screen belongs to, and views that add nothing new.

## What it measures

Every expected field is one point (`score.ts`):

| Field | Point for |
|---|---|
| `account` | the account the rows are imported into |
| `row` | each expected row found |
| `noExtra` | each extracted row that is expected |
| `date`, `sign`, `amount`, `description`, `pending` | each found row |
| `balanceAfter` | each found row that prints a running balance |
| `original` | each payment in a foreign currency |
| `duplicate` | each row correctly marked (or not) as already imported |
| `balance`, `period`, `balanceDate` | each statement or screen |
| `wrapper` | contributions, bonus, allowance used and cash, on investment accounts |
| `totals` | the money in and money out totals a statement prints |
| `holding`, `holdingValue`, `holdingUnits`, `holdingIsin` | each holding |
| `figure`, `figureYear` | each tax figure |
| `noExtraFigure`, `noExtraSection` | each figure or account the document does not state (a point lost) |
| `noExtraHolding` | each holding read from a document that shows none, or other ones (a point lost) |
| `nothingNew` | every case: recognised as adding nothing new when it adds nothing, and never otherwise |
| `noClaim` | a note that states what the document does not say, such as where money went (a point lost) |
| `payslip`, `payslipNet`, `payslipCodes`, `payslipLine`, `payslipNoExtraLine`, `payslipYtd` | with `--everything`: each payslip read in full, its net pay, codes and period, every line, no extra line, each year-to-date value and employer cost |
| `printed`, `printedPrivate` | with `--everything`: each value the document prints that nothing else holds; a name or NI number kept among them (a point lost) |
| `termsLimit`, `termsRate`, `termsNoExtraRate`, `termsMinimum` | with `--everything`: an account's credit limit, each rate it prints (what it applies to, the rate, when it ends), no extra rate, and a card's minimum payment and due date |

Rows are aligned before scoring: an exact date and amount first, then near misses. So a sign or
date error counts as that error, not as a missing row plus an extra one.

## Results

Each run writes `results/<time>_<prompt version>_<label>.json`: the totals by field, kind and tag,
and each case's score, errors, cost and duration. The files are small and kept in git, so a prompt
or parser change can be compared with the runs before it. PDFs and screenshots spend the Claude
plan: a full run is about 22 extractions.
