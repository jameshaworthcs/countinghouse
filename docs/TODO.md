# TODO: what is approved, waiting or held

Read this before starting work, and update it before finishing. It is an index: one short entry each, detail
behind the link, 8 KB at most.

- **Never act on an item under *Awaiting owner approval*.** *Approved next* is ready to pick up.
- **Log what you leave behind** (deferred, held, found but not fixed) here, in the change that found it or through
  whoever coordinates the work. Chat, scratch files and pull request comments do not count.
- **Check the live state first.** An entry was true on its date; the code, the pull request and git win.
- When the owner decides, add the date and the decision, then move the item. Open pull requests need no entry
  unless something about them is waiting. Drop the oldest completed items past ten.
- **This repository is public.** Only neutral notes about the code and the rules it follows, with invented figures.
  Personal details, private links, machine names and security problems never go here
  ([SECURITY.md](../SECURITY.md) says how to report one).

Larger ideas are in [ROADMAP.md](ROADMAP.md).

Updated: 2026-12-31

## Awaiting owner approval

- [ ] **Hosting the demo** ([HOSTED_DEMO.md](HOSTED_DEMO.md), step 3). Ask once the read-only mode is merged.

## Approved next

- [ ] **The hosted demo's read-only mode** ([HOSTED_DEMO.md](HOSTED_DEMO.md), steps 1 and 2). Approved by the owner on
  2026-12-31. It deploys nothing.

## Deferred / held

- [ ] **A copy of a tax document can still count twice when both wait together.** Committing one does not untick the
  other for figures that are not Gift Aid (an interest certificate, say), nor for a gift on a draft you changed: the check
  at commit (`recheckDraft`) looks at rows only. Uploaded after the commit, the copy is left out.

- [ ] **A stored gift with no day can still leave out dated ones drafted after it.** Uploaded later, or drafted again when the
  app starts, each equal dated receipt is unticked as its copy, and "Commit all ready" files it. One stored gift should
  stand for one receipt across imports too.

- [ ] **CH-T12: no input for a pension already in drawdown today** (after #143). Planning counts it as untouched, so a
  year at 55 or 56 from 6 April 2028 can show as short when it is not. Resume when: HMRC's draft Order (article 43A,
  [UK_RULES.md](UK_RULES.md), "Pensions") is made; check the rule against it then too.

- [ ] **CH-T18: small capital paid back cannot be taken as a part disposal.** HMRC may accept one (CG57835), which can use
  up a year's exempt amount ([FORMULAS.md](FORMULAS.md) §24). It always comes off the cost here. Resume when: the owner has one.

- [ ] **The column form's preview shows pending rows** (after #224). The import leaves out rows whose status says no money
  moved; `csv-preview.ts` shows them as payments.

- [ ] **Two or more reversals alone in a money out or money in column** (after #224). All with a minus, they read as the
  file's usual sign with no warning, even on a current account whose balances only fit as money owed (`sidesPrinted`).

- [ ] **Equal payments on one day can be put in the wrong order** (after #224). Their balances fit either way round, and the
  reader's `oldestFirst` does not look at the opening balance, so the draft's opening and closing balances can be wrong.

- [ ] **A pool's history can show two "Opening holding you gave" lines** (after #238). The second is for shares sold
  before that day and bought back since, and the answer does not say which is which. Give that change a kind of its own
  in `src/shared/cgt.ts`, and its words in `components/cgt/Trace.tsx`.

- [ ] **A gap of a penny or so can pass as rounding on an account you own under half of.** When your share of it is under
  half a penny, "Why your total changed" calls it `rounding`, with no warning. `health.ts` still checks the full balance.

- [ ] **Rows recorded before `csv-10` keep the day their UTC stamp printed.** One late on 5 April in BST is in the wrong tax
  year until its document is read again and the change accepted ([INGESTION.md](INGESTION.md), "The day of a timestamp").
  Nothing lists them yet.

- [ ] **An OFX file's bracketed zone is not read** (`20260405233000[0:GMT]` is 5 April). Resume when: a bank's file has times.

## Recently completed

- [x] 2026-12-31: a branch rebased over someone else's commit already on its remote can be pushed, and a commit on one
  remote is checked before it goes to another ([LEAK_GUARD.md](LEAK_GUARD.md), "What a push checks").
- [x] 2026-12-31: a CSV's UTC times are dated by the UK's day, pensions count as earned for a student loan, meters stay within
  their range, and three company tabs fit a 320px screen.
- [x] 2026-12-31: every page and card says what it could not load and offers to try again, privacy mode's blur grows with
  the text, and the demo has a taxable account with a buy-back, a takeover and a part sale.
- [x] 2026-12-31: equal Gift Aid receipts on different days are both ticked (#232), and a copy waiting beside its receipt is
  unticked once that is committed ([FORMULAS.md](FORMULAS.md) §11).
- [x] 2026-12-31: a lone amount with a minus in a money out or money in column holds the import when no balance settles it,
  and the column form's preview has the import's signs ([INGESTION.md](INGESTION.md), "What a CSV says as a whole").
- [x] 2026-12-31: #222 to #226 are live, at `a3a95da`.
- [x] 2026-12-31: the month review says "Taken from cash" when current accounts went down ([FORMULAS.md](FORMULAS.md) §18).
- [x] 2026-12-31: CH-T16, each final-salary pension follows its scheme's own revaluation and increases, caps included
  (#222, [FORMULAS.md](FORMULAS.md) §23). RPI rules are not modelled.
- [x] 2026-12-30: takeovers, demergers, capital and equalisation paid back and transfers between spouses are worked out
  from what the owner records, and shown with splits on the Capital gains tab ([FORMULAS.md](FORMULAS.md) §24).
- [x] 2026-12-30: CH-T15, Self Assessment and Tax documents name overlapping rent, self-employment income,
  benefits in kind and Gift Aid figures to check, including annual statements issued later. Separate lines
  for the same period on one form count without a warning ([FORMULAS.md](FORMULAS.md) §11).
