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

Updated: 2027-01-02

## Awaiting owner approval

- [ ] **Hosting the demo** ([HOSTED_DEMO.md](HOSTED_DEMO.md), step 3). The read-only mode and its signed image are built.
  Ask once both are merged and the first image is published. To decide: whether to host it now, and on which server.

## Approved next

Nothing.

## Deferred / held

- [ ] **A payment in whose reference names the receiving bank is not linked to the account it came from.** "From ALEX TAYLOR -
  EXAMPLEBANK-TOPUP" in one of two or more accounts at Example Bank is read as naming the others there, which rules out the
  other bank's row (`transferEvidence`). Both stay transfers, so no spending or income is wrong.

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

- [ ] **The range of a projection is too narrow for pensions that grow very differently.** `simulate` and `retirement`
  (`model.ts`) take it from all of them as one portfolio with today's mix, though the faster one becomes most of it. £10,000
  at no growth beside £10,000 at 7% with 15% volatility, over 30 years: £46,000 to £101,000, and about £31,000 to
  £161,000 worked out exactly. The middle is right. It needs each account's own spread, and how they move together, in
  `momentPath` ([FORMULAS.md](FORMULAS.md) §§6 and 7) and its Monte Carlo check.

- [ ] **Confirm enacted CTA 2010 s464ZA(1), (4), (5) on legislation.gov.uk** (and CTM61645) once the site returns, and
  tighten #254's CTM61630 Example 2 overpayment note ([ROADMAP.md](ROADMAP.md#section-464za-matching-and-hmrc-example-2-formulasmd-22-after-254)).

- [ ] **Rarer CGT, director's-loan and takeover cases** (known; most are marked to check or cost more tax, but **some give less
  tax with no warning**: netted PAYE, an extra £0 takeover row, cash at a stale rate, a journal that both debits and credits
  the loan): listed with invented figures in
  [ROADMAP.md](ROADMAP.md#known-rarer-tax-edge-cases).

- [ ] **A long pull request title fails `main`.** The squash adds " (#254)" to it, and over 72 characters the commit message check
  stops CI before its tests. Check the title, with its number, in the pull request's own CI.

- [ ] **A gap of a penny or so can pass as rounding on an account you own under half of.** When your share of it is under
  half a penny, "Why your total changed" calls it `rounding`, with no warning. `health.ts` still checks the full balance.

- [ ] **Rows recorded before `csv-10` or `ofx-8` keep the day their stamp printed.** One late on 5 April in BST is in the wrong
  tax year until its CSV is read again and the change accepted, or an OFX row's date is corrected by hand
  ([INGESTION.md](INGESTION.md), "The day of a timestamp"). Nothing lists them yet.

- [ ] **An OFX balance taken part way through a UK day counts that day's later payments as in it.** Only a stamp past the
  UK's midnight is checked against them ([INGESTION.md](INGESTION.md), "The day of a timestamp"). Banks also stamp a
  payment noon when they mean its day, so the times alone cannot settle it.

## Recently completed

- [x] 2027-01-02: a takeover's new shares that a platform also shows as bought for £0 count once (#256,
  [FORMULAS.md](FORMULAS.md) §24). #253 to #256 are live, at `d772199`.
- [x] 2027-01-02: a director's loan repaid and borrowed again is matched by what the Act says is left, in HMRC's order, and the
  page says where another order changes the tax (#254); pay in a journal with other things is no longer all taken as your
  income (#255, [FORMULAS.md](FORMULAS.md) §22).
- [x] 2027-01-02: capital losses are never used twice past a year with unread sales, and mixed or missing years accept
  your figure marked to check (#253, [FORMULAS.md](FORMULAS.md) §24).
- [x] 2026-12-31: the hosted demo's read-only mode, `FINANCE_PUBLIC_DEMO=1`, and its signed container image
  ([HOSTED_DEMO.md](HOSTED_DEMO.md), steps 1 and 2).
- [x] 2026-12-31: a branch rebased over someone else's commit already on its remote can be pushed, and a commit on one
  remote is checked before it goes to another ([LEAK_GUARD.md](LEAK_GUARD.md), "What a push checks").
- [x] 2026-12-31: an OFX file's times are dated by the UK's day, a QIF record with no end mark is never lost unseen, Enter saves
  in every dialog, and a save that fails is announced ([INGESTION.md](INGESTION.md)).
- [x] 2026-12-31: a CSV's UTC times are dated by the UK's day, pensions count as earned for a student loan, meters stay within
  their range, and three company tabs fit a 320px screen.
- [x] 2026-12-31: every page and card says what it could not load and offers to try again, privacy mode's blur grows with
  the text, and the demo has a taxable account with a buy-back, a takeover and a part sale.
- [x] 2026-12-31: equal Gift Aid receipts on different days are both ticked (#232), and a copy waiting beside its receipt is
  unticked once that is committed ([FORMULAS.md](FORMULAS.md) §11).
