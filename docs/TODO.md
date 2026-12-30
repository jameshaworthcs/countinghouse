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

Updated: 2026-12-30

## Awaiting owner approval

None.

## Approved next

**Import**

- [x] **CH-T1 (done 2026-12-30): account headings shortened to `Acct Type` or `A/C Type`** (after #113). `KIND_HELD` in
  `src/server/ingest/csv.ts` knows only "card" and "account", so such a column can be read as the payment's
  direction and flip signed amounts.
- [x] **CH-T2 (done 2026-12-30): a saved column mapping keeps its direction rule without checking it again** (after #113). A later file
  that signs its own amounts can have them flipped. Check the file's signs each time, and say so in
  [INGESTION.md](INGESTION.md).
- [x] **CH-T10 (done 2026-12-30): columns saved from a signed file do not learn a debit or credit column** (after CH-T2). A later file
  with no signs is read as all money in.

**Pensions**

- [x] **CH-T3 (done 2026-12-30): a balance you typed loses a same-day tie to a forecast** (after #120). `yearlyIncomes` in
  `src/server/analytics/balances.ts` puts forecasts last. A correction you typed should win; state the rule in
  [FORMULAS.md](FORMULAS.md).
- [x] **CH-T4 (done 2026-12-30): a forecast on a defined contribution pension makes an old balance look up to date** (after #120).
  `lastUpdated` should count forecasts only for final-salary and State Pensions.
- [x] **CH-T9 (done 2026-12-30): HMRC's State Pension forecast still wins a same-day tie with an income you typed** (after CH-T3).
  `investments` in `src/server/analytics/investments.ts` puts HMRC's records last.
- [x] **CH-T5 (done 2026-12-30): final-salary income starts at your retirement age, not the scheme's** (`otherPensionAge`
  in `src/server/analytics/planning.ts`). A scheme that pays later was counted too early unless you edited the age. Each
  account now has its scheme's age (`pension.payableAge`). Revaluation is CH-T16.
- [x] **CH-T13 (done 2026-12-30): Tax → Allowances takes contributions with no relief off threshold income.** `pensionTaperIncome` in
  `src/server/analytics/allowances.ts` took off all that is paid by relief at source. Only what has relief counts (at
  most the higher of £3,600 and earnings), as Planning does, so a taper could be missed on low pay with high dividends.

**Dividends**

- [x] **CH-T6 (done 2026-12-30): say when an account's own rows may be incomplete** (after #104). With one general account, a provider's
  document is left out when the account has any dividend rows in its period. If those rows cover only part of it, the
  yield is too low and no note says so.
- [x] **CH-T7 (done 2026-12-30): a provider you added is matched even if you hold only an ISA there** (after #119). `providerOf` in
  `src/server/analytics/statement-account.ts` asks for any account, so a similarly named provider's document can miss
  the general account it belongs to and be counted twice.
- [x] **CH-T11 (done 2026-12-30): a dividend statement with a tax year and no days is added to its account's own rows**
  (after #139). `dividendsOf` in `src/server/analytics/allowances.ts` read it as one more payment, so £2,000 could
  count as £4,000.

## Deferred / held

- [ ] **CH-T12: no input for a pension already in drawdown today** (after #143). Planning counts it as untouched, so a
  year at 55 or 56 from 6 April 2028 can show as short when it is not. Resume when: HMRC's draft Order (article 43A,
  [UK_RULES.md](UK_RULES.md), "Pensions") is made; check the rule against it then too.

- [ ] **CH-T15: rent, self-employment, benefit and Gift Aid figures for overlapping days are added up** (after #171). £12,000
  for the year and £3,000 for a quarter of it count as £15,000, on the return and in Tax documents: the quarter may be
  part of the year or other money. Resume when: a rule can tell the two apart, or say so for you to check.

- [ ] **CH-T16: a final-salary pension's own revaluation and increases are not modelled** (after CH-T5). Planning has its
  income rise with inflation before and after it starts; a scheme may cap that or not raise it at all. Resume when:
  the owner wants each scheme's rule kept on its account.

- [ ] **CH-T17: an equal refund with no bank id can be offered as new** (after CH-T8). Step 2 of `classifyDuplicates`
  in `src/server/ingest/dedup.ts` takes rows in turn, by the posted day first. With one refund made on the day an equal
  one was posted, a list by the day made matches one to the other's record and offers the first again, as new or to
  check. Resume when: matching by day, amount and description is next changed.

## Recently completed

- [x] 2026-12-30: interest on a general investment account counted whether marked Interest or Investment income, together
  and beside an annual certificate (`interestOf`).
- [x] 2026-12-30: CH-T8, equal refunds under one bank id keep their own details when one is made on the day another is
  posted.
- [x] 2026-12-30: this file, and `AGENTS.md` as a link to `CLAUDE.md`, so every coding agent reads the same rules.
- [x] 2026-12-30: a payment's direction read from a debit or credit column (#113).
- [x] 2026-12-30: a final-salary pension's own forecast counted (#120).
