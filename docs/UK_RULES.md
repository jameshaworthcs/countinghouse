# UK rules

All figures live in dated tables in [`src/shared/uk.ts`](../src/shared/uk.ts). A tax year runs from
**6 April to 5 April**; rows apply from the tax year they name until superseded. When the rules
change, add a row there and update this page. The 2026/27 figures were checked against gov.uk,
HMRC, the FSCS and the Bank of England on 29 September 2026 (sources at the end).

## Tax-year allowances

| From | ISA | Cash ISA (under 65) | LISA | JISA | Pension AA | Taper threshold / adjusted / min | MPAA | Dividend allowance | CGT exempt |
|---|---|---|---|---|---|---|---|---|---|
| 2016/17 | £15,240 | none | none | £4,080 | £40,000 | £110k / £150k / £10k | £10,000 | £5,000 | £11,100 |
| 2017/18 | £20,000 | none | £4,000 | £4,128 | £40,000 | | £4,000 | £5,000 | £11,300 |
| 2018/19 | | | | £4,260 | | | | £2,000 | £11,700 |
| 2019/20 | | | | £4,368 | | | | | £12,000 |
| 2020/21 | | | | £9,000 | | £200k / £240k / £4k | | | £12,300 |
| 2023/24 | | | | | £60,000 | £200k / £260k / £10k | £10,000 | £1,000 | £6,000 |
| 2024/25 | | | | | | | | £500 | £3,000 |

Other parameters:

- **Personal Savings Allowance:** £1,000 basic, £500 higher, £0 additional (since 2016/17).
- **Starting rate for savings:** £5,000. It shrinks by £1 for every £1 of other income above the
  personal allowance, and is gone at £17,570. Other income is all that is "not from savings or dividends"
  (HMRC's technical note of 26 November 2025): pay, pensions, profits and rent. It is kept at £5,000 to 2030/31.
- **Personal allowance:** £12,570 (from 2021/22). It tapers by £1 for every £2 of income over
  £100,000, and is frozen to 2030/31 (Budget 2025).
- **Income tax (England, Wales, Northern Ireland), 2026/27:**
  - 20% on the first £37,700 above the allowance;
  - 40% up to £125,140;
  - 45% above.
  - The basic-rate band is frozen to 2030/31.
  - Earlier years: £32,000 (2016/17), £33,500, £34,500, £37,500 (2019/20 and 2020/21), then
    £37,700.
  - The additional rate started at £150,000 until 2022/23.
  - Scottish taxpayers' pay, pensions and profits have Scottish bands ("Self Assessment", below).
- **What the personal allowance is set against** (`allowanceOrdering`):
  - to 2026/27, whatever leaves the least tax (ITA 2007 s25(2));
  - from 2027/28, "income which is not property, savings or dividend income first", then the balance
    against property, savings or dividend income "in the way which is most beneficial" (HMRC's
    technical note of 26 November 2025). It applies across the UK.
- **Lump Sum Allowance:** £268,275; **Lump Sum and Death Benefit Allowance:** £1,073,100 (both from
  2024/25). Usually 25% of a pension can be taken tax-free, within the Lump Sum Allowance.
- **Dividend tax rates:**
  - 8.75%, 33.75% and 39.35% to 2025/26;
  - from 2026/27, 10.75% basic, 35.75% higher and 39.35% additional (unchanged).
  - The dividend allowance is £500.
- **Savings income tax rates:** from 2027/28, 24% basic, 44% higher, 49% additional, across the UK.
  Budget 2025 had set 22%, 42% and 47%, which Finance Act 2026 legislated; Budget 2026 raised them two
  points more. The 24%, 44% and 49% await Finance Bill 2026-27.
- **Property income** (`propertyTaxRates`):
  - to 2026/27, taxed with pay at the same rates;
  - from 2027/28, 24% basic, 44% higher, 49% additional in England, Wales and Northern Ireland (Budget
    2026, as for savings, and awaiting Finance Bill 2026-27: Finance Act 2026 s7 has 22%, 42% and 47%). It is stacked above other non-savings income and below savings and dividends;
  - Scotland and Wales can set their own. The Scottish Budget of 3 December 2026 proposed 25%, 26%, 27%,
    48%, 51% and 54% for 2027/28. Until they are resolved the app keeps a Scottish taxpayer's property
    income at the Scottish rates for pay, which would be too low if they pass;
  - relief for residential finance costs will be given at the property basic rate. The app does not work
    that relief out.
- **Relief at source:** a net pension contribution is grossed up at the basic rate, 20% (£80 →
  £100).
- **High Income Child Benefit Charge:**
  - from 2024/25, it starts above £60,000 of adjusted net income, at 1% of the benefit for every
    £200, reaching the full benefit at £80,000;
  - before that, £50,000 and £60,000.
- **Child Benefit** (`CHILD_BENEFIT_RATES` in `src/shared/planning-lab/tax.ts`, used only by the Planning Lab):
  a week, £26.05 for the eldest or only child and £17.25 for each other in 2025/26; £27.05 and £17.90 in
  2026/27. A tax year counts the weeks whose Monday falls in it. 2027/28's are not in the table until HMRC
  publishes them, so 2026/27's stand and the page says so.
- **Trading and property allowances:** £1,000 each (from 2017/18). Gross trading income above
  £1,000 must be reported; above £2,500 you must register for Self Assessment.
  Rent above £1,000 must be too: HMRC is told by 5 October after the tax year, by contacting it or by
  registering for a return (GOV.UK, [Renting out your property: paying tax](https://www.gov.uk/renting-out-a-property/paying-tax)).
  The allowance is on rent before costs, and each joint owner has one for their own share.
- **Rent a Room Scheme** (`rentARoomLimit`): £7,500 a year from 2016/17 for letting furnished
  accommodation in your own home, £3,750 if you share the income. Below it the exemption is automatic
  and there is nothing to do; above it a return is needed (GOV.UK, [The Rent a Room Scheme](https://www.gov.uk/rent-room-in-your-home/the-rent-a-room-scheme)).
- **Capital gains** (shares and funds: "Capital Gains Tax on shares", below):
  - The annual exempt amount is £6,000 for 2023/24 and £3,000 from 2024/25 (to 2027/28 in Budget 2026's Annex A).
  - **Business Asset Disposal Relief** (`badrRate`): 10% on disposals to 5 April 2025, 14% in 2025/26,
    18% from 6 April 2026. The return only names the rate: it does not work the relief out.
  - If you are registered for Self Assessment, gains must be reported when total disposal
    proceeds exceed £50,000, even with no tax due (TMA 1970 s8C: the "amount or value of the consideration",
    so before the costs of selling). Before 2023/24 the threshold was 4 × the exempt amount.

### Capital Gains Tax on shares

The working is [FORMULAS.md](FORMULAS.md) §24. The rates are dated by the day of disposal in `CGT_RATES`
(`src/shared/cgt.ts`), as 2024/25 has two sets; the exempt amount, the limit on proceeds and the relief's rate
are the year's in `src/shared/uk.ts`, and a test holds the two files to the same rates.

| Disposals | Within the basic rate band | Above it | Exempt amount | BADR |
|---|---|---|---|---|
| 2016/17 to 2022/23 | 10% | 20% | by year, above | 10% |
| 2023/24 | 10% | 20% | £6,000 | 10% |
| 6 April to 29 October 2024 | 10% | 20% | £3,000 for the year | 10% |
| 30 October 2024 to 5 April 2025 | 18% | 24% | | 10% |
| 2025/26 | 18% | 24% | £3,000 | 14% |
| 2026/27 and 2027/28 | 18% | 24% | £3,000 | 18% |

- **Which shares were sold** (HS284), in this order:
  1. those bought the same day: all of a day's purchases are one purchase and its sales one sale (TCGA 1992 s105(1));
  2. those bought in the 30 days after, the earliest sale and the earliest purchase first (s106A(4) and (5)).
     30 days after is within it and 31 is not (CG51560);
  3. the section 104 pool, at its average cost (s104).

  The last step HS284 gives, matching what is left with purchases later still, is for shares sold before they
  were owned. The app does not take it: a sale of more than it can find was far likelier of shares bought before
  the records start, so its cost is said to be missing.
- **An ISA's shares are apart.** The ISA Regulations 1998 reg. 34 treat them as held "in a capacity other than
  that in which he holds any other securities of the same class", so a purchase in an ISA is not matched with a
  sale outside it: "bed and ISA" makes the gain or loss real. A pension's are its trustees', and exempt (TCGA 1992 s271).
- **Gilts are exempt** (TCGA 1992 s115(1)(a); CG54900): no gain on one is a chargeable gain. s16(2) applies what the Act says
  of which gains are chargeable to losses too, so a loss on one is not allowable. Qualifying corporate bonds are exempt by the
  same section, but nothing in the records says which bonds qualify: they are still counted, so check any you sold.
  - **A gilt strip is a gilt** for this (Sch 9 para 1A), but it is always a deeply discounted security (ITTOIA 2005 s443), so a profit
    on it is taxed as income (s427, Part 4 Chapter 8). The app does not work that out: put it on the return yourself.
  - **Treasury bills** are not gilt-edged securities (Sch 9 paras 1 and 1A), and other countries' bonds are not either.
  - **If your broker uses an unusual name** and a gilt is counted as taxable, say that it is one: Assumptions & research →
    Funds & providers → Add a fund, with its ISIN (or its name just as your broker prints it) and the type "gilt". That
    is taken before anything else its name says, but not against another country's ISIN or a fund's, a note's or a bill's
    name. In `instruments.json` it is `"type": "gilt"`, and `aliases` holds its other names.
- **What counts as cost:** what was paid, with fees and stamp duty (s38). A platform's currency conversion fee is
  recorded with its dealing fees and counted with them; s38 does not name it, so check a large one.
- **Other currencies:** each purchase in pounds at the rate on its own day and each sale at the rate on its own
  (CG78310): never the gain worked out in the other currency and converted.
- **Income a fund kept** is cost once it has been taxed as yours: a notional distribution (CG57707, HS284), and an
  offshore reporting fund's excess reportable income, on its fund distribution date, six months after its
  period ends (SI 2009/3001 regs 94 and 99). For units sold before that date, it counts just before the sale (reg. 99(5)).
- **Losses:** the year's own come off first, all of them; then the exempt amount; then earlier years' losses, only
  down to it (s1K). A loss counts only once HMRC has been told of it (s16(2A)), within 4 years of the end of its tax year.
- **2024/25:** the exempt amount, losses and the unused basic rate band may each go where they save most (s1K(5),
  s1I). HMRC's calculation of that year's return uses only the rates from before 30 October, so the difference
  goes in SA108 box 51.
- **When they go on a return** (TMA 1970 s8C; the SA108 notes): gains "before taking off any losses" over the
  exempt amount, proceeds over £50,000, or a loss to claim.
- **SA108:** all of one class of share sold on a day is one disposal (box 23); box 24 is before costs.

- **Reorganisations** (ss126 to 130; HS285). A split, a consolidation, a bonus issue or a takeover paid in shares is no disposal,
  and the new shares are "the same asset, acquired as the original shares were acquired" (s127). They are not matched with a sale in
  the 30 days before (HS285, Example 3).
  - **A takeover** has s127 when the new company ends with over 25% of the old one's ordinary shares, makes a general offer for control, or has most of
    the votes (s135), and not when a main purpose is to avoid the tax (s137). The company's circular says so.
  - **Money that came too** is a disposal of part (s128(3)), its cost by market value (ss128(4) and 129).
  - **A demerger** that is an exempt distribution is the same (s192). Quoted shares share the cost by their prices on the first day
    both were quoted (s130). A company that is not quoted: by what each is worth on the day one is sold (s129), which the app does not work out.
- **Capital paid back** (s122) is a disposal of part of the shares, unless it is small: then it comes off their cost. HMRC takes as
  small 5% or less of what the shares were worth just before it, or £3,000 or less whatever that is (CG57835; `SMALL_CASH` in `src/shared/cgt.ts`). HS285 says "less than £3,000": at £3,000 exactly the
  manual's words are taken. When a small one is more than the cost, you can elect to take all the cost off it, and the rest is a gain (s122(4)).
  - An ordinary dividend, and anything else taxed as income, is not one (s122(5)(b)).
- **Equalisation** in a fund's first distribution is "not income" and "a return of the initial price paid", off the cost of the units (CG57705).
  On accumulation units, only the income the fund keeps, which is taxed, adds to the cost (CG57707).
- **Spouses and civil partners living together** pass shares at no gain and no loss (s58): your partner has them at your cost. So do those who have
  separated, up to the end of the third tax year after the one they separated in or their divorce, if sooner, and after that only under a divorce agreement or order (s58(1C) and (1D), from 6 April 2023; HS281).
  Otherwise it is a sale at market value. Such a transfer is not a "chargeable disposal" for the limit on proceeds (TMA 1970 s8C(3)(b)).
  - **Which shares go** is by the same order as a sale: ss105 and 106A are of any disposal, and leave none of these out. HMRC's manual gives no example, so check one with
    purchases within 30 days of it.

Not worked out: crypto, loan notes from a takeover (qualifying corporate bonds hold the gain over, s116), rights sold unpaid, gifts to anyone but a spouse or civil partner (give each as a sale at
market value), shares held on 31 March 1982, any relief, and purchases while not resident in the UK (s106A(5A)).

### Payroll: PAYE and employee NI

Used only to estimate the deductions on pay that is owed and not yet paid ([FORMULAS.md §17](FORMULAS.md),
"Expected pay"); a payslip's own figures always stand. Monthly pay only.

- **Employee Class 1 NI, category A** (`employeeNi`), from 2024/25 (2026/27 checked on 1 October
  2026):

  | | a week | a month | a year |
  |---|---|---|---|
  | Primary threshold | £242 | £1,048 | £12,570 |
  | Upper earnings limit | £967 | £4,189 | £50,270 |

  8% between them, 2% above. It is worked out for each pay period on its own, never over the year,
  so two months' pay in one payslip uses one threshold, not two. Years before 2024/25 are not
  modelled (2022/23 and 2023/24 changed rates part-way through).
- **PAYE tax codes** (`shared/paye.ts`): `L`, `M`, `N` and `T` codes and `0T` give an allowance of
  (number × 10 + 9) a year; `K` codes add that to pay instead; `BR`, `D0` and `D1` tax all pay at
  20%, 40% and 45%; `NT` takes none. No code takes more than half the pay (the overriding limit,
  only for `K` codes before 6 April 2015:
  [SI 2014/2689](https://www.legislation.gov.uk/uksi/2014/2689/made)). `M1`, `W1`
  or `X` after a code means each month is taxed on its own (the emergency basis, `1257L M1`);
  otherwise it is cumulative over the tax year. Bands are pro rata to the months counted. A `C`
  (Welsh) code uses these rates; an `S` (Scottish) code is not worked out.

### Cash ISAs from April 2027 (cut dropped in Budget 2026)

- Autumn Budget 2025 announced a **£12,000** cash-ISA limit for savers under 65 from 2027/28, with
  anti-circumvention rules to support it: no transfers from stocks & shares or IF ISAs into cash
  ISAs, and a 22% charge on interest on cash held inside stocks & shares ISAs.
- Budget 2026 (28 October 2026) dropped the cut: "the government will retain the cash ISA limit at
  £20,000 for all savers over 18 years old from April 2027". The whole ISA allowance can still go
  into cash, so the app sets no separate cash cap for any year.
- The anti-circumvention rules existed only to support the lower cash limit. Budget 2026's overview
  does not restate them, and the app does not model them.
- `cashIsaLimitUnder65` stays in the tables (null in every year) in case a cap returns; the app
  would apply it using your date of birth, with the full limit from the start of the tax year in
  which you turn 65.

### State Pension

| From | Full new State Pension a week | a year |
|---|---|---|
| 2016/17 | £155.65 | |
| 2017/18 | £159.55 | |
| 2018/19 | £164.35 | |
| 2019/20 | £168.60 | |
| 2020/21 | £175.20 | |
| 2021/22 | £179.60 | |
| 2022/23 | £185.15 | |
| 2023/24 | £203.85 | |
| 2024/25 | £221.20 | |
| 2025/26 | £230.25 | |
| 2026/27 | **£241.30** (+4.8%, with earnings) | £12,547.60 |

- **How it rises:** the triple lock, by the highest of earnings growth, CPI inflation and 2.5%.
  The app's `statePension.growth` assumption follows it.
- **Fallback:** without your forecast, the app uses the full rate, labelled as a fallback. Your
  gov.uk forecast replaces it, since the amount depends on your National Insurance record.
- **State Pension age** (current law, `statePensionDate`):

  | Born | State Pension age |
  |---|---|
  | 6 October 1954 – 5 April 1960 | 66 |
  | 6 April 1960 – 5 March 1961 | 66 and 1–11 months (6 April – 5 May 1960: 66 and 1 month; each later month of birth one more) |
  | 6 March 1961 – 5 April 1977 | 67 |
  | 6 April 1977 – 5 April 1978 | a fixed date from 6 May 2044 (born 6 April – 5 May 1977) to 6 March 2046, two months later for each later month of birth |
  | 6 April 1978 onwards | 68 |

  The move from 67 to 68 is subject to the statutory reviews and may change.

### Lifetime ISA

- £4,000 a year, counted within the £20,000.
- 25% government bonus (up to £1,000 a year).
- Open aged 18–39; contributions and bonus stop at 50.
- 25% withdrawal charge, except:
  - for a first home up to £450,000;
  - from age 60;
  - on terminal illness.
- From **29 October 2026** a first home **over** the £450,000 cap pays a 20% charge instead of 25%
  (Budget 2026; `LISA_OVER_CAP_CHARGES` in `uk.ts`). Every other unauthorised withdrawal still pays
  25%.
- The charge applies to the whole withdrawal, so you get back 75% of the value. That loses the
  bonus plus 6.25% of your own money; the app shows this "penalty-adjusted value" (the 25% case).
  From your 60th birthday that is the whole value, with no charge.
- **First Time Buyer ISA** (Budget 2026): it replaces the LISA for new savers, launching **April
  2029** once primary and secondary legislation are in place.
  - A 25% government bonus on the final balance, up to £20,000, paid on withdrawal for a first home
    worth up to £450,000.
  - Existing LISA holders can keep saving into and using their accounts under the current rules.
  - HM Treasury consulted on it from June to 18 August 2026.
  - The app does not model it yet: nothing can be opened before 2029.
  - The new bonus is to be paid on subscriptions at purchase. Limits, bonus and price cap are to
    be announced at a future fiscal event.

### Pensions

- Annual allowance £60,000 since 2023/24, including employer contributions and tax relief.
- Tapered by £1 for every £2 of adjusted income over £260,000 (when threshold income exceeds
  £200,000), down to £10,000.
  - Threshold income is net income, less relief-at-source contributions (gross), plus pay given up by
    salary sacrifice under an arrangement made after 8 July 2015.
  - Adjusted income is net income, plus contributions taken from pay before tax, plus the employer's.
  - The app takes every salary sacrifice arrangement as made after that day, and does not know of lump
    sum death benefits or relief claimed on overseas schemes.
- Unused allowance can be carried forward from the previous 3 tax years if you were a member of a
  scheme (FA 2004 s228A). A year's own allowance goes first, then the earliest year's. A year that went
  over its own allowance has already used some of what the years before it left. A tapered year leaves
  what is unused of its tapered allowance.
- **Money purchase annual allowance:** £10,000 since 2023/24, for what is paid into money purchase
  pensions after you first take flexible income from one: from the day after it (FA 2004 s227F(3)), so
  what went in earlier that tax year has the year's own allowance. Unused allowance from earlier years
  cannot add to it.
- Relief at source: a net £80 personal contribution is grossed up to £100. Higher and additional
  rate relief is claimed through Self Assessment. The £100 is the tax year's in which the £80 was paid (FA 2004
  s192), for the return and the annual allowance, though the provider has the £20 from HMRC weeks later.
  So a statement to 5 April may not show the £20 on a payment in March; it still belongs to that year. One total
  with no relief beside it can be the £80 or the £100: the account's rows say which ([FORMULAS.md](FORMULAS.md) §11).
- **Normal minimum pension age** rises from **55 to 57 on 6 April 2028** (FA 2004
  [s279(1)](https://www.legislation.gov.uk/ukpga/2004/12/section/279); HMRC's
  [PTM062100](https://www.gov.uk/hmrc-internal-manuals/pensions-tax-manual/ptm062100)). It is the age on the day
  a pension is drawn on, not the day you reached 55. Born on or before 6 April 1971, you are 57 by then; born on
  or after 6 April 1973, you never have it at 55. In between, a pension is open from 55 to 5 April 2028, then
  shut until you are 57. Protected pension ages are not modelled.
  - **Only what is untouched shuts.** Money moved into drawdown by 5 April 2028 can still be paid out at 55 or 56,
    as an authorised payment (HMRC's
    [Pension Schemes Newsletter 180](https://www.gov.uk/government/publications/pension-schemes-newsletter-180-april-2026/newsletter-180-april-2026),
    April 2026, which calls this provisional). Until 57 no more can be moved in, no tax-free cash comes from doing so,
    and no lump sum that is part tax-free (UFPLS) can be taken.
  - The law for it is still a draft: article 43A in the
    [draft Order](https://www.gov.uk/government/consultations/normal-minimum-pension-age-transitional-provisions-regulations/draft-legislation-accessible-version)
    HMRC consulted on until 28 September 2026. It was not made when this was checked, on 30 December 2026.
  - The app has no input for a pension already in drawdown today: Planning counts all of it as untouched, so it can
    show a year at 55 or 56 as short that your drawdown would pay for.
- **Final-salary pensions:** the least a scheme must raise one by, with CPI, has a cap of 2.5% or 5% a year. A scheme's
  own rules can give more.
  - **Once it is paid** (Pensions Act 1995 [s51](https://www.legislation.gov.uk/ukpga/1995/26/section/51)): up to 5% for
    service from April 1997 to 5 April 2005, and up to 2.5% for service since. The law asks for nothing on most
    earlier service.
  - **Until it is paid, once you have left** (Pension Schemes Act 1993
    [Sch 3](https://www.legislation.gov.uk/ukpga/1993/48/schedule/3)): up to 5% for service before 6 April 2009, and up to
    2.5% for service since, over the whole wait and not year by year.
  - The caps are `PENSION_INCREASE_CAPS`. The app offers them as choices and never applies one by itself: which a scheme
    uses is yours to say on the account ([FORMULAS.md](FORMULAS.md) §23).
- Salary sacrifice: from 6 April 2029, pension contributions above £2,000 a year made by salary
  sacrifice become subject to National Insurance (Budget 2025; informational only).

### FSCS

- Deposit protection is **£120,000 per person per banking licence from 1 December 2025** (it was
  £85,000). Joint accounts are covered to £240,000, and temporary high balances to £1.4m.
- The app sums cash (current, savings, cash ISA) per institution FSCS group and warns at 80% of
  the limit.
- Brands sharing a licence (e.g. Halifax and Bank of Scotland; HSBC, first direct and M&S Bank)
  share a group. Edit the groups in Settings → Data & git.
- NS&I is 100% Treasury-backed and excluded.

## Companies

A company you run, from two sides: your director's loan with it, and, when you keep its books here,
its own periods and deadlines.

### A director's loan

What your company owes you, or you owe it (FORMULAS.md §9). The app warns of two rules, from the
account's balance (`src/shared/uk.ts`, analytics/director-loan.ts). It does not work out a date or a
sum due: a loan's tax is the company's to work out with its accountant, and the warning does not read
the company's books (below), which are the company's records, kept apart.

- **Loans to participators (CTA 2010 s455).** Only for a **close company** (most owner-managed
  companies are) lending to a **participator** in it, such as a shareholder: the warning says so. It
  owes Corporation Tax on what is still owed when it is due: **the day after 9 months from the end of
  the accounting period** the loan was made in (s455(3)). The rate is the **dividend upper rate of
  the tax year the loan was made** (ITA 2007 s8(2); Finance Act 2016 s50, for loans made on or after
  6 April 2016; a flat **25%** before). `s455Rate` reads it from the year's dividend rates in
  `TAX_YEAR_PARAMS`, so the two never disagree: **32.5%** for loans made 2016/17 to 2021/22,
  **33.75%** 2022/23 to 2025/26, **35.75%** from 6 April 2026 (the dividend upper rate's rise in
  Budget 2025). The warning gives each part of what you owe at the rate of the tax year you borrowed
  it (FORMULAS.md §9), and the table for a part borrowed before the first day the app knows.
- **Relief on repayment (CTA 2010 s458).** Repaid (or released) before the tax is due, none is paid
  on what was repaid. Repaid later, the company claims the tax back: within **4 years** of the end of
  the financial year in which it was repaid, and the relief is not given until **9 months** after the
  end of the accounting period in which it was repaid.
- **Released or written off.** The company's s455 tax is relieved (s458), but the amount released is
  taxed as the participator's income (ITTOIA 2005 s415).
- **Repaying and borrowing again (CTA 2010 s464ZA).** Repayments of **£5,000 or more** and new
  borrowing of **£5,000 or more** within any **30-day** period, the new borrowing in a later
  accounting period than the loan repaid, are matched, whichever came first and as far as the new
  borrowing is not itself repaid in the 30 days (s464ZA(2)): the repayment counts against the new
  borrowing, not the old. Each such match leaves what it used out of the next, and out of its £5,000 (s464ZA(4) and (5)).
  The Act does not say which 30 days come first; HMRC's manual starts with the earliest (CTM61630). A company's books work
  this out, and say where another order would change the tax (FORMULAS.md §22). So is a repayment made while **£15,000 or
  more** is owed, when there are arrangements to borrow again (£5,000 or more). Neither applies where the repayment is itself taxed as the
  participator's income, such as a dividend or salary used to clear the loan (s464ZA(6)). Finance Act
  2025 s81 re-enacted ss464C and 464D in Chapter 3 as ss464ZA and 464ZB, treated as in force from
  30 October 2024, and repealed s464B (`S455_REBORROWING`). Checked on 1 January 2027, while legislation.gov.uk was down, in
  [WIPO Lex's copy of Finance Act 2013](https://wipolex-res.wipo.int/edocs/lexdocs/laws/en/gb/gb276en.html) (Schedule 30, s464C as enacted) and
  [the 2025 draft clause](https://www.gov.uk/government/publications/corporation-tax-close-company-shareholders-anti-avoidance-measure/draft-legislation-accessible-version),
  whose s464ZA(1) to (6) have the same words.
- **Beneficial loans (ITEPA 2003 s180).** A loan to an employee or director (the company you work
  for) whose total outstanding is over **£10,000 at any time in a tax year** is a benefit in kind,
  taxed on the interest at HMRC's official rate less any interest paid, and the company owes Class 1A
  National Insurance on it (Finance Act 2014 s22: £10,000 from 2014/15, £5,000 to 2013/14; both rows
  in `BENEFICIAL_LOAN_THRESHOLDS`). The app warns when the most you owed the company on any day of
  this tax year so far is over it; the official rate itself is not used.

### Periods and deadlines (a company's books)

For a private limited company whose books are kept here (FORMULAS.md §22): what it must file and pay,
and by when, worked out by the pure functions and tables in `src/shared/uk.ts` ("Companies: periods
and deadlines"). Months are calendar months; a number of months after a day ends on the
corresponding day, or the month's last day when the month has none (CA 2006 s443(2), (4)). A month's
end runs to a month's end: by s443(3) for Companies House's periods, and by HMRC's practice for
Corporation Tax (CTM01800 for payment; CTM93040 for returns: a period to 28 February before a leap year
files on 29 February, one to 29 February on 28 February). Each rule is a row dated from when it is in
force (`ruleOn`), looked up by the period's own date, so a later change is never applied to an earlier
period: accounts from 6 April 2008 (CA 2006 Part 15, SI 2007/3495 art 3; CA 1985's earlier periods are
not covered), confirmation statements from 30 June 2016 (Part 24 as substituted by the Small Business,
Enterprise and Employment Act 2015 s92, SI 2016/321; annual returns are not covered), Corporation Tax
for accounting periods ending from 1 July 1999 (Corporation Tax Self Assessment), and VAT returns
from 1 April 2019 (Making Tax Digital, every return made online).

- **Accounting reference periods (CA 2006 ss391–392).** The default accounting reference date is the
  last day of the month in which the anniversary of incorporation falls (s391(4), for a company
  incorporated in Great Britain from 1 April 1996, in Northern Ireland from 22 August 1997, or after
  the Act's commencement). The first period begins on the day of incorporation and is more than 6
  months and not more than 18 months, ending on the reference date (s391(5)); later ones are 12
  months. A notice under s392 shortens or extends a period, never past 18 months (s392(5)), and an
  extension is not effective within 5 years of an earlier one (s392(3), with exceptions); the app
  takes the periods you set and refuses one over 18 months, but does not check the 5 years: copy
  shortened or extended periods from the Companies House register. A February reference date means the month's last day, the 29th in a leap year: the default is "the
  last day of the month" (`ACCOUNTING_PERIOD_RULES`, `defaultAccountingReferenceDate`).
- **Accounts (CA 2006 s442).** A private company delivers its accounts within **9 months** after the
  end of the period (s442(2)(a)). For a first period longer than 12 months, the later of **9 months
  from the first anniversary of incorporation** and **3 months from the end of the period**
  (s442(3)): 21 months from incorporation for most. Not worked out: a shortened period's 3 months
  from the notice (s442(4)) and the Secretary of State's extension (s442(5)–(5A)). The first
  anniversary of a 29 February incorporation is taken as 28 February: the Act does not settle it, and
  this errs early (1 March would give a day later) (`ACCOUNTS_FILING_RULES`,
  `accountsFilingDeadline`).
- **Confirmation statement (CA 2006 s853A).** Delivered within **14 days** after the end of each
  review period (s853A(1)). The first review period is 12 months beginning with the day of
  incorporation, each later one 12 months beginning the day after the last (s853A(5)); a statement
  made up to an earlier day starts the next review period the day after it (s853A(6)), and its
  made-up date is no later than the review period's last day (s853A(4)). So the first is made up to
  the day before the anniversary of incorporation, as Companies House shows it, and **one made up
  early is still due 14 days after its review period's end**, not after its made-up date: filed by
  then, it is not late (`CONFIRMATION_STATEMENT_RULES`, `confirmationStatementDue`).
- **Corporation Tax accounting periods (CTA 2009 ss9–10).** One begins when the company **comes
  within the charge** (s9(1)(a)): when it starts to carry on business (s9(2)) or has a source of
  income. That is wider than trade: interest on its bank account alone brings it within the charge
  (GOV.UK, "Dormant for Corporation Tax": "Trading includes … getting interest"). Another begins
  straight after one ends (s9(1)(b)). One ends on the first of: **12 months from its beginning**
  (s10(1)(a)); its accounting date, or the end of a period it makes up no accounts for
  (s10(1)(b)–(c)); **starting or ceasing to trade** (s10(1)(d)); and the other events of s10(1) the
  app does not know of. So a period of account longer than 12 months is two accounting periods: 12
  months, and the rest. The books say when it came within the charge (`withinChargeFrom`); when they
  do not, the app assumes incorporation and the company's page says it is an assumption. Dormant for
  Corporation Tax (`null`): no CT600 or payment is listed; a company that has received a notice to
  deliver a Company Tax Return must still file one (showing it dormant), so a period HMRC's notice
  sets is entered as a period you set. The day trade started (`tradeStartedOn`) ends a period there,
  the next beginning on it; periods you set (HMRC's notice) are used as they are (`CT_PERIOD_RULES`).
- **Corporation Tax payment (TMA 1970 s59D).** Due on **the day after 9 months from the end of the
  accounting period** (s59D(1)): 1 January for a period to 31 March, the first day of the tenth month
  for any period to a month's end (CTM01800). This is for companies that do not pay by instalments:
  large companies pay quarterly instalments (s59E and the Corporation Tax (Instalment Payments)
  Regulations 1998), which the app does not work out (`CT_PAYMENT_RULES`, `ctPaymentDue`).
- **Company tax return, CT600 (FA 1998 Sch 18 para 14).** Due on the last day of the latest of: **12
  months from the end of the accounting period**; **12 months from the end of the period of account**
  its last day falls in, if that is not longer than 18 months, or **30 months from its beginning** if
  it is; and **3 months from HMRC's notice** to deliver it (para 14(1)(a)–(d), (2)). So both returns
  for a 15-month period of account are due 12 months after it ends (CTM93050, example 3), with
  months counted a month's end to a month's end (CTM93040). The
  notice's 3 months are not worked out: a notice served late gives a later date (`CT_RETURN_RULES`,
  `ct600Due`).
- **VAT returns.** Each return is for a period ending on the dates HMRC set (VAT Regulations 1995 reg
  25(1)): monthly (HMRC's "stagger 0"), or quarterly in one of three **staggers**: stagger 1 quarters
  end in **March, June, September and December**, stagger 2 in **April, July, October and January**,
  stagger 3 in **May, August, November and February** (HMRC's DMBM530020). The first return is for the
  period that includes the day of registration and begins on it (reg 25(1)). A return is due "not
  later than **the last day of the month next following the end of the period**" (reg 25(1)); HMRC
  allow **7 days more** for one made online and paid electronically, by direction under reg 25A(20)
  (VAT Notice 700/12), and under Making Tax Digital every return is made online. So a period to 31
  March is due by 7 May, and one to 10 February by 7 April (the last day of March, and 7 days), not
  17 March; the day does not move for a weekend. Under **annual accounting**, the return for the year
  is due by **the last working day of the second month after it** (reg 50(2)(b)). For an annual
  accounting period shorter than 4 months, GOV.UK's guidance gives 1 month after it ("VAT Annual
  Accounting Scheme: return and payment deadlines"): that is guidance, not reg 50, and the app follows
  it. The app counts a working day as a weekday that is not one of the bank holidays in England and
  Wales that can end a month (Good Friday, Easter Monday, the last Mondays of May and August; Banking
  and Financial Dealings Act 1971 Sch 1): a holiday moved by proclamation is not known. Payments are
  due by the same day; annual accounting's advance payments and payments on account are not worked
  out. The schemes a company may account for VAT by are below ("VAT schemes") (`VAT_STAGGERS`, `VAT_QUARTER_END_MONTHS`, `VAT_RETURN_RULES`,
  `vatReturnDue`, `lastWorkingDayOfMonth`).
- **Micro-entity accounts.** A filing of accounts may keep the balance sheet's lines **A to K** of
  the micro-entity format 1 (Small Companies and Groups (Accounts and Directors' Report) Regulations
  2008, Sch 1 Part 1 Section C): called up share capital not paid, fixed assets, current assets,
  prepayments and accrued income, creditors due within one year, net current assets (liabilities),
  total assets less current liabilities, creditors due after more than one year, provisions for
  liabilities, accruals and deferred income, capital and reserves.

### VAT rates (a company's books)

The rates a coding's VAT helper works with (`VAT_RATES`, `vatRateOn`; FORMULAS.md §22): the **standard
rate, 20%** from 4 January 2011 (VATA 1994 s2(1), as amended by Finance (No. 2) Act 2010 s3), and the
**reduced rate, 5%** (VATA 1994 s29A and Sch 7A). The temporary rates for hospitality, holiday
accommodation and attractions (5% from 15 July 2020, 12.5% from 1 October 2021 to 31 March 2022) were
rates for those supplies alone, not changes to these; earlier rates (17.5%, 15%) are not covered. VAT
in a VAT-inclusive amount is the amount × rate ÷ (1 + rate): one sixth at 20%, one twenty-first at 5%.
A **reverse charge** (VATA 1994 s8, services bought from abroad; VAT Notice 741A) has the buyer account
for the VAT on what it paid: output VAT and input VAT of the same amount, which a fully taxable company
reclaims in the same return, so nothing is paid. The amounts are the coding's: the helper only fills
them in.

What the books let the company claim (FORMULAS.md §22, "What VAT may be claimed"):

- **Blocked input tax.** VAT on business entertainment (Value Added Tax (Input Tax) Order 1992, SI
  1992/3222, art 5) and on a motor car (art 7) is not reclaimable: coded there, it takes no VAT. A van
  is not a car, and has a class of its own.
- **VAT paid by a director.** The company may treat VAT as its input tax only on a supply made to it
  (VATA 1994 s24(1)), and must hold a VAT invoice for it (VAT Regulations 1995 reg 29(2); VAT Notice
  700, "Who can reclaim"): a supply invoiced to the director personally is the director's. Under the cash
  accounting scheme (Part VIII of the Regulations, regs 56–65) input tax is claimed when payment is made
  (reg 57): the books take the day the director paid the supplier as the company's agent, the company
  meeting the full cost (HMRC's VIT13400), a judgment; the cautious alternative is the day the company
  repays the director ("VAT returns", below).
- **Before registration** (VAT Regulations 1995 reg 111): input tax on goods supplied to the company
  within 4 years before it registered, and still held (or used to make goods still held) when it
  registered, and on services supplied within 6 months before it, may be claimed in its first return,
  with the invoices and, for goods, a stock account. Goods on hand or used up before registration, and
  services used up for goods disposed of before it, are not claimable; the app checks the 4 years and
  6 months, and leaves "still held" to you.
- **Pre-incorporation costs** (Companies Act 2006 s51): a contract made for a company before it is
  formed is the person's who made it, until the company adopts it; the books take such a cost in on the
  day of incorporation. Reg 111(2) lets a company claim VAT on goods and services supplied to the person
  who became a member or officer, for its business, before it was incorporated, on the same terms.

### VAT returns (a company's books)

What the VAT return worked out from the books follows (FORMULAS.md §22, "VAT returns";
`analytics/vat-return.ts`; the dated rows in `src/shared/uk.ts`, "VAT returns from a company's books").
The return is prepared and checked here; it is filed through Making Tax Digital software, never from
the app. A UK VAT specialist's review (27 November 2026) confirmed the box rules, the exclusions, the
pence, the reverse charge's timing, reg 111 in the first return, the error-correction limits and netting,
the penalty points rules and the thresholds.

- **The boxes** (VAT Notice 700/12 section 3). Box 1 is "the VAT due on all goods and services you
  supplied in the period", reverse charge VAT included; box 2 VAT on acquisitions, since 1 January 2021
  only of goods brought into Northern Ireland from the EU (not supported: 0); box 3 boxes 1 and 2; box 4
  "the total amount of deductible VAT charged on your business purchases", the reverse charge's
  included; box 5 the difference of boxes 3 and 4, never negative (HMRC repay when box 4 is larger).
  Box 6 is "the total value of all your business sales and other specific outputs but leave out any
  VAT": zero-rated, reduced rate and exempt supplies, reverse charge transactions, and supplies outside
  the scope of UK VAT under the place of supply rules of Notice 741A; not money put in by the owner,
  loans, dividends, gifts of money or insurance claims. Box 7 is "the total value of your purchases and
  expenses but leave out any VAT": reverse charge transactions and imports included; not wages and
  salaries, PAYE and National Insurance, money taken out by the owner, loans, dividends, gifts of money,
  insurance claims, MOT certificates, vehicle licence duty, local authority rates, or "expenditure that's
  outside the scope of VAT because it is not consideration for a supply". A purchase outside UK VAT
  because of where it was supplied (a hotel abroad) is not that, and is in box 7. So the books have two
  treatments: `outside` (not a supply: left out) and `abroad` (supplied outside the UK: in box 6 or 7).
  Boxes 8 and 9 are goods between Northern Ireland and the EU (not supported: 0), also in boxes 6 and 7.
- **Cash accounting** (VAT Regulations 1995 Part VIII, reg 57; VAT Notice 731 paras 4.4–4.7): output tax
  goes on the return for the period in which payment is received, input tax on the one in which payment
  is made (a card payment on the day of its voucher, a cheque on the later of its date and when it was
  sent or received, a transfer on the day the account is credited); boxes 6 and 7 are by payments too
  (Notice 700/12 para 4.2). The books post each payment on its day, which is the return's. A cost a
  director pays for the company is taken on the day the director paid the supplier as the company's
  agent, the supply being the company's because it meets the full cost (HMRC's VIT13400): a judgment;
  the cautious alternative is to claim when the company repays the director. VAT on goods and services
  bought before registration that qualifies is treated as input tax of the first return (reg 111(3);
  Notice 731 para 3.2: "reclaim the VAT as though it was input tax on your first VAT Return"), so its
  amount is in box 7 of that return beside its VAT in box 4, keeping the two consistent.
- **Invoiced on one side of registration and paid on the other.** VAT is on what was supplied while
  registered (VATA 1994 s4), so the tax point decides, not the payment. Invoiced before registration and
  paid after: in no return, but for a purchase's VAT claimed under reg 111, whose 4 years and 6 months
  run back from registration to the supply. Invoiced before deregistration and paid after, by the
  scheme:
  - under cash accounting, on the **final return**, which "must account for all outstanding VAT on supplies
    made and received before deregistration", paid or not (Notice 731 para 6.12; reg 63(1)). Relief for a
    debt gone bad (para 6.6) is not worked out;
  - under standard accounting, on the return for the period of its tax point, the day it was invoiced. That
    may be an earlier return than the final one, and the payment changes nothing.
- **The day of deregistration** (`deregisteredOn`) is the effective date of cancellation, and is not a
  registered day: "Registration ceases at midnight on the day preceding the EDC" (HMRC VATDREG14000). The day
  of registration is the first registered day; the day before `deregisteredOn` is the last, and the final
  return ends on it. What is supplied on `deregisteredOn` or later is in no return.
- **The scheme's limits** (Notice 731 paras 2.1, 2.5 and 6.4; reg 58(1), the joining limit of
  £1,350,000 substituted from 1 April 2007 by SI 2007/768): a business may join when it expects its
  taxable supplies in the next year to be £1.35 million or less, and must leave at the end of the period
  in which the annual value of its taxable supplies, the disposal of stock and capital assets included,
  reaches £1.6 million, accounting then for the VAT on everything outstanding (or over a further 6
  months, where allowed). The scheme excludes hire purchase and similar agreements, imports and
  acquisitions, the domestic reverse charge (para 2.7), and supplies whose payment is not due in full
  within 6 months or that are invoiced before they are made (reg 58(2)(e)–(f)): the books cover none of
  the first, and do not detect the last two (`VAT_CASH_ACCOUNTING_RULES`).
- **The reverse charge** on services bought from abroad (Notice 741A para 5.2): output tax in box 1,
  input tax in box 4, the full value of the supply in boxes 6 and 7. Its tax point is reg 82's (HMRC's
  VATTOS9450; Notice 700 para 15.12): a service is "treated as being made when [it is] performed", or
  when paid if that is earlier (reg 82(2), (5)(a)); one supplied over a period, "at the end of the
  periods in respect of which payments are made or invoices issued", or when paid if earlier (reg 82(4),
  (5)(b)); a continuous supply with no billing period and no payment, at the end of each calendar year
  (Notice 700 para 15.12). The books take the earlier of payment and the end of the period the coding
  says the service covers, warning when it says none; for a journal (no payment), that period's end if
  invoiced, else the year's end.
- **Pence.** Boxes 1–5 are pounds and pence. Boxes 6–9 are whole pounds: HMRC's Making Tax Digital API
  types them as numbers with zero decimals, and the paper return said "whole pounds only". No current
  HMRC guidance says whether pence are dropped or rounded; the app leaves them out, which never
  overstates a box.
- **Correcting errors** (VAT Notice 700/45 sections 4.2–4.7; Notice 700/12 para 6.6). The net value of
  errors on earlier returns (the VAT due to HMRC less the VAT due to the business) may be corrected on
  the current return, "using boxes 1 and 4 of the return for the period of discovery" (method 1), when
  it is no more than £10,000, or between £10,000 and £50,000 and no more than "1% of the box 6 (net
  outputs) VAT Return declaration due for the return period in which you discover the errors"
  (Notice 700/12 para 6.6 says "before correction"). Above that, or for errors made deliberately, they
  are reported separately (method 2), which may be chosen for errors of any size: online or in writing,
  since form VAT652 was withdrawn ("You can no longer correct errors in your VAT Returns using form
  VAT652", GOV.UK, 8 September 2025). Each part of an error is corrected within 4 years: output tax, and
  input tax over-claimed, from the end of the period the error was in; input tax under-claimed from the
  return's due date; the limit does not apply to deliberate errors. These limits apply from 1 July 2008
  (`VAT_ERROR_CORRECTION_RULES`).
- **Late submission penalty points** (Finance Act 2021 Sch 24; GOV.UK, "Penalty points and penalties if
  you submit your VAT Return late" and "Remove penalty points"). For VAT periods starting on or after
  1 January 2023 (the default surcharge for periods to 31 December 2022): a point for each return
  submitted late, nil and repayment returns included, but not the first return after registration, the
  final return after cancellation or a one-off return (Sch 24 para 2's table). The thresholds go by the
  length of the period: more than 20 weeks, 2 (annual returns); more than 8 weeks and up to 20, 4
  (quarterly); 8 weeks or less, 5 (monthly). At the threshold a £200 penalty, and another for each later
  late return. Below it a point expires "on the last day of the month, 24 months after" the deadline's
  month, 25 months when the deadline was a month's last day. At it, points are reset after a period of
  compliance (annual 24 months, quarterly 12, monthly 6) with all returns due in the previous 24 months
  submitted. Changing frequency adjusts them: annual to quarterly +2, annual to monthly +3, quarterly to
  annual −2, quarterly to monthly +1, monthly to annual −3, monthly to quarterly −1, never below zero.
  The app lists returns filed late and shows these rules; HMRC's own count is in the business's VAT
  account (`VAT_PENALTY_RULES`, `vatPointExpiry`, `vatFrequencyOfPeriod`).
- **Late payment penalties** (Finance Act 2021 Sch 26; GOV.UK, "How late payment penalties work if you
  pay VAT late", updated 10 July 2025), for VAT periods starting on or after 1 January 2023: none if paid
  within 15 days; "3% on the VAT you owe at day 15" for 16 to 30 days; "3% of what was outstanding at day
  15 plus 3% of what is still outstanding at day 30" from day 31, and a second penalty at "a daily rate
  of 10% per year on the outstanding balance" from day 31. The page does not say since when: the app
  dates these rates from 1 April 2025, when they took effect as far as is known, and shows a payment due
  earlier without figures (earlier rates not covered). Late payment interest is charged besides and not
  worked out (`VAT_LATE_PAYMENT_RULES`).
- **Registration and deregistration thresholds** (VATA 1994 Sch 1 paras 1 and 4; VAT Notice 700/1 and
  its supplement). A business must register when its taxable turnover in the last 12 months goes over
  the registration threshold (effective from the first day of the second month after), or it expects to
  go over it in the next 30 days alone. Turnover is counted by the supplies made (their tax point, Sch 1
  para 1); the books count by payment, so credit sales not yet paid are missing and an unregistered
  company's figure can be too low. A registered business may cancel when HMRC are satisfied that "the
  value of his taxable supplies in the period of one year then beginning will not exceed £88,000" (Sch 1
  para 4(1)): a test of the year ahead, so the past 12 months below it are a hint only. Taxable turnover
  is "the total value of everything you sell that is not VAT exempt or 'out of scope'", zero-rated sales
  included, with services received from abroad under the reverse charge (Notice 700 para 5.4); interest
  is exempt, and supplies of the business's capital assets are disregarded (Sch 1 para 1(7)).
  Registration / deregistration: £70,000 / £68,000 from 1 April 2010; £73,000 / £71,000 from 1 April
  2011; £77,000 / £75,000 from 1 April 2012; £79,000 / £77,000 from 1 April 2013; £81,000 / £79,000
  from 1 April 2014; £82,000 / £80,000 from 1 April 2015; £83,000 / £81,000 from 1 April 2016; £85,000 /
  £83,000 from 1 April 2017; £90,000 / £88,000 from 1 April 2024, unchanged from April 2026
  (`VAT_REGISTRATION_THRESHOLDS`).
- **Deregistration's final return** accounts for VAT on the stock and other assets held on the day of
  cancellation when VAT on them was or could have been reclaimed and "the total VAT due on these assets
  is over £1,000" (GOV.UK, "Cancel your VAT registration"; Notice 700/11; VATA 1994 Sch 4 para 8): not
  worked out; the final return says so (`VAT_DEREGISTRATION_ASSETS_RULES`).

### VAT schemes (a company's books)

A company's books say how it accounts for VAT and when that changed (`books.vat.scheme`,
`schemeHistory`; FORMULAS.md §22, "Which return a posting is in" and "The Flat Rate Scheme"): each
return follows the scheme in force in its own period. **Cash accounting** (Notice 731) is above.

- **Standard accounting** (VAT Notice 700 section 14; VATA 1994 s6): VAT falls on the tax point, not
  the payment. The books take the day the invoice was issued (`invoicedOn`) or the day it was paid,
  whichever is earlier: an invoice issued or a payment received before the supply is made is the tax
  point, "to the extent covered by the invoice or payment" (s6(4)). So a deposit is in the return for the
  day it was received, though it is invoiced later. The rule that a VAT invoice issued within 14 days
  after the supply sets the tax point (s6(5)) is not worked out: the books do not hold the day of supply.
- **Changing scheme.** Cash accounting is joined and left at the start of a VAT period (Notice 731
  paras 3.1 and 6.1), and an amount already accounted for on its invoice is not counted again when it
  is paid. On leaving it, the VAT on everything outstanding is due on the last return under it (para
  6.4); the further 6 months the Notice allows are not worked out. The Flat Rate Scheme may be left
  within a period (Notice 733 para 12.1).
- **The Flat Rate Scheme** (VAT Notice 733, updated 18 December 2025; VAT Regulations 1995 regs
  55A–55V; `VAT_FLAT_RATE_RULES`, from 1 April 2017). VAT due is a percentage of flat rate turnover,
  VAT included (para 7.4), and VAT on purchases is not reclaimed, but for capital goods below:

  | Rule | Figure | Notice 733 |
  |---|---|---|
  | Joining: taxable turnover expected in the next year, VAT left out | £150,000 or less | paras 2.5, 3.1 |
  | Leaving: total income in the year to the anniversary of joining, VAT included, sales of capital assets left out | more than £230,000 | para 12.2(a) |
  | Leaving: total income expected in the next 30 days alone | more than £230,000 | para 12.2(b), not checked here |
  | A limited cost business, whatever its sector | 16.5% | para 4.4 |
  | The first year of VAT registration, until the day before its first anniversary | 1 percentage point off | para 4.7 |
  | A single purchase of capital expenditure goods whose VAT may be reclaimed, VAT included | £2,000 or more | para 15.2 |

  - **Limited cost business** (paras 4.4 and 4.6): relevant goods, VAT included, cost less than 2% of
    flat rate turnover, or more than 2% but less than £1,000 a year (£250 for a quarter). Services,
    capital goods, food and drink for you or your staff and most vehicle costs are not relevant goods. The books
    cannot tell which goods qualify, so the app warns and never changes the rate by itself.
  - **Turnover** (paras 6.2–6.4): every supply with its VAT, zero-rated, reduced rate and exempt ones
    included; not bank interest, supplies outside the scope of UK VAT, or capital goods whose VAT was
    reclaimed. Reverse charge purchases are dealt with outside the scheme. It is counted by payments
    received (section 9, the default) or by tax point (section 8). The retailer's method (section 10)
    is not covered.
  - **Two rates in one period** (paras 4.11–4.12) are worked out apart, each on its own days.
  - **Box 6** holds the turnover with its VAT (para 7.7 lists the figure without it as a common error).
  - **Capital goods** (paras 15.1–15.9): bought to be used in the business and not used up within a
    year; not for resale or hire, and never services. Sold later, one whose VAT was reclaimed bears VAT
    at the normal rate, outside the scheme; one whose VAT was not goes in the flat rate turnover.
  - **Stopping** (paras 9.3 and 9.6): supplies not yet paid for are accounted for in the last return
    under the cash based method, unless the company goes straight to cash accounting, when each keeps
    the flat rate and falls on its payment. The adjustment for stock on leaving (paras 12.8–12.9) and
    bad debt relief (section 14) are not worked out.
  - **The sectors** (`VAT_FLAT_RATE_SECTORS`, shared/company-books.ts; para 4.3, which gives them on
    GOV.UK's "VAT Flat Rate Scheme"):

    | Rate | Trade sectors |
    |---|---|
    | 14.5% | Accountancy or book-keeping; Architect, civil and structural engineer or surveyor; Computer and IT consultancy or data processing; Labour-only building or construction services; Lawyer or legal services |
    | 14% | Management consultancy; Real estate activity not listed elsewhere |
    | 13.5% | Financial services |
    | 13% | Film, radio, television or video production; Hairdressing or other beauty treatment services; Secretarial services |
    | 12.5% | Catering services including restaurants and takeaways \*; Entertainment or journalism |
    | 12% | Any other activity not listed elsewhere; Boarding or care of animals; Business services not listed elsewhere; Estate agency or property management services; Investigation or security; Laundry or dry-cleaning services |
    | 11% | Advertising; Agricultural services; Photography; Publishing; Social work; Veterinary medicine |
    | 10.5% | Computer repair services; Forestry or fishing; Hotel or accommodation \*; Manufacturing fabricated metal products; Travel agency |
    | 10% | Mining or quarrying; Repairing personal or household goods; Transport or storage, including couriers, freight, removals and taxis |
    | 9.5% | General building or construction services; Hiring or renting goods; Library, archive, museum or other cultural activity; Manufacturing not listed elsewhere |
    | 9% | Manufacturing food; Manufacturing yarn, textiles or clothing; Packaging |
    | 8.5% | Printing; Repairing vehicles; Sport or recreation; Wholesaling not listed elsewhere |
    | 8% | Membership organisation; Retailing pharmaceuticals, medical goods, cosmetics or toiletries; Wholesaling agricultural products |
    | 7.5% | Retailing not listed elsewhere; Wholesaling food |
    | 6.5% | Farming or agriculture not listed elsewhere; Pubs \*; Retailing vehicles or fuel |
    | 5% | Post offices |
    | 4% | Retailing food, confectionery, tobacco, newspapers or children’s clothing |

    \* From 15 July 2020 to 30 September 2021, then from 1 October 2021 to 31 March 2022: catering 4.5%
    then 8.5%, hotels 0% then 5.5%, pubs 1% then 4%.

### The micro-entity formats (a company's chart of accounts)

The chart of accounts (`shared/ledger.ts`, FORMULAS.md §22) maps each code to a line of the
micro-entity accounts: the balance sheet's format 1 and the profit and loss account's format in the
Small Companies and Groups (Accounts and Directors' Report) Regulations 2008 (SI 2008/409), Sch 1 Part 1
Section C, inserted by the Small Companies (Micro-Entities' Accounts) Regulations 2013 (SI 2013/3008),
for a company preparing micro-entity accounts under FRS 105.

- **Balance sheet (format 1):** A called up share capital not paid; B fixed assets; C current assets;
  D prepayments and accrued income; E creditors: amounts falling due within one year; F net current
  assets (liabilities); G total assets less current liabilities; H creditors: amounts falling due after
  more than one year; I provisions for liabilities; J accruals and deferred income; K capital and
  reserves. F and G are totals; a code whose balance can be either way (a bank account, the director's
  loan, VAT) is shown under C as a debit and E (or H for a loan) as a credit.
- **Profit and loss account:** A turnover; B other income; C cost of raw materials and consumables; D
  staff costs; E depreciation and other amounts written off assets; F other charges; G tax; H profit or
  loss (their total).

The Corporation Tax treatment beside each code is where the tax computation starts, not a ruling:
depreciation is added back for capital allowances (CTA 2009 s53, capital expenditure not deductible),
client entertaining is not allowable (s1298), formation costs are capital in nature, and interest
received is a non-trading loan relationship credit (Part 5). A car's capital allowances have rules of
their own (CAA 2001 Part 2 Ch 10A), not worked out.

### A period's accounts (FRS 105)

The period-end postings and the period's accounts (FORMULAS.md §22, "At a period's end", "The period's
accounts" and "Locking") follow FRS 105, The Financial Reporting Standard applicable to the
Micro-entities Regime (the Financial Reporting Council; paragraphs as in its September 2024 edition):

- **The accrual basis** (para 2.24): items are recognised when they meet the definitions, not when cash
  moves, so a cost or income covering other periods is prepaid, accrued or deferred by its days; one
  billed or invoiced and not yet paid at a period end is a trade creditor or debtor.
- **Comparatives** (paras 3.7 and 3.10): the preceding period's amount beside every amount; and the
  level of rounding used is stated (para 3.13(d)).
- **Property, plant and equipment** (Section 12): measured at cost less accumulated depreciation (para
  12.14); major components with different patterns of use depreciated separately (12.15: one asset each
  here, so a component is coded as an asset of its own); the depreciable amount (cost less residual
  value) allocated on a systematic basis over its useful life (12.17), the charge in profit or loss
  (12.16); a change of residual value or useful life is a change in an accounting estimate (12.18),
  recognised prospectively from the period of the change (paras 8.12–8.13); depreciation begins when it
  is available for use and ceases when it is derecognised (12.19); a method that reflects how its
  benefits are used, straight line among them (12.21). Derecognised on disposal or when no benefits are
  expected (12.26), the gain or loss in profit or loss, never as turnover (12.27). The app's convention,
  by whole months with a full month when bought and none when it leaves (or a full month in each, the
  company's choice), is a policy within these (DECISIONS 2026-11-27).
- **Intangible assets other than goodwill** (Section 13): only those acquired separately are recognised;
  one generated internally is an expense (paras 13.4–13.5); a finite useful life (13.9), not more than
  ten years when it cannot be estimated reliably (13.10); amortised on a systematic basis, straight line
  when the pattern cannot be determined reliably (13.11–13.12), residual value nil unless 13.13 applies.
  **Goodwill** acquired with a trade follows the same (para 14.2, applying 13.9–13.14), at most 10 years
  when its life cannot be estimated reliably.
- **Provisions** (Section 16): written in a journal to `provisions` (balance sheet line I).
- **Impairment** (Section 22): not supported yet; the books refuse a hand-written write-down on a
  depreciation code.
- **Errors** (Section 8): a material prior period error is corrected retrospectively, by restating the
  comparatives or the opening balances (paras 8.16–8.17), with a note. A journal in the period the error
  was found names the period it corrects (FORMULAS.md §22, "Prior-period adjustments"); the accounts
  filed stay as they were. Accounts already delivered that were defective are revised under CA 2006
  s454, which is not supported here. An error that is not material goes through an ordinary journal.
- **Distributions** (CA 2006 s830): a dividend only out of profits available for distribution
  (accumulated realised profits less accumulated realised losses), justified by the relevant accounts
  (ss836–838). The books check each dividend against the profit and loss reserve on the day it is paid,
  a practical test that leaves unrealised profits and interim accounts to you.
- **Whole pounds**: Companies House's online filing of micro-entity accounts takes the figures in whole
  pounds, and a total on the accounts is the total of what they show (its WebFiling help lists net
  current assets and total net assets with what they are made of, has no line for total assets less
  current liabilities, and takes a breakdown of fixed assets, current assets and capital and reserves
  without asking for one), so a total is worked out from the rounded figures here, never rounded itself, and the
  rounding difference sits in the profit and loss reserve.
- Capital allowances for the tax computation are below ("Corporation Tax"); a car's own rules and the
  intangibles regime (CTA 2009 Part 8) are not worked out.

### Filing the accounts (a company's books)

The micro-entity accounts as a company files them at Companies House (FORMULAS.md §22, "Filing the
accounts"; `src/shared/uk.ts`, "Companies: the size of a company"; `shared/accounts-filing.ts`). The
app prepares them; you file them, by hand: nothing calls Companies House.

- **Qualifying as a micro-entity** ([CA 2006 s384A](https://www.legislation.gov.uk/ukpga/2006/46/section/384A)).
  A company qualifies in its first financial year if it meets the qualifying conditions in that year
  (s384A(1)); in a later year, if it meets them in that year (s384A(2)), but meeting or ceasing to meet
  them on its balance sheet date "affects its qualification as a micro-entity only if it occurs in two
  consecutive financial years" (s384A(3)). It meets them when it satisfies **two or more** of: turnover
  not more than the limit, balance sheet total not more than the limit, and average number of employees
  not more than 10 (s384A(4)). The turnover limit is "proportionately adjusted" for a financial year
  that is not in fact a year (s384A(5): only turnover; the app adjusts by days over the days of the 12
  months beginning with its first, a judgment; a year of 52 or 53 weeks, which a financial year made up
  to a day within 7 days of the reference date can be (s390(2)–(3)), counts as a year); the balance sheet total is "the aggregate of the amounts
  shown as assets in the company's balance sheet" (s384A(6): A + B + C + D of format 1); employees are
  the monthly numbers of persons employed under contracts of service, added and divided by the months
  of the year (s384A(7)). A parent company qualifies only if its group qualifies as small (s384A(8)).
- **The limits** (`COMPANY_SIZE_RULES`, by the first day of the financial year): **£632,000 turnover,
  £316,000 balance sheet total, 10 employees** for financial years beginning before 6 April 2025; **£1
  million, £500,000 and 10** for those beginning on or after it
  ([SI 2024/1303](https://www.legislation.gov.uk/uksi/2024/1303)
  [reg 2(2)](https://www.legislation.gov.uk/uksi/2024/1303/regulation/2/made) and
  [reg 9](https://www.legislation.gov.uk/uksi/2024/1303/regulation/9/made); in force 6 April 2025).
  Deciding a year beginning on or after 6 April 2025, a company is treated as having met the conditions,
  and qualified, in any earlier year in which it would have under the new limits
  ([reg 3(2)–(3)](https://www.legislation.gov.uk/uksi/2024/1303/regulation/3/made)), so the earlier
  years are judged by the new limits; the app applies the decided year's row to the years before
  throughout (exact for the micro-entity limits, unchanged from 2013 to 2025). Years beginning before 1
  January 2016 are not covered. Companies House's guidance says the same ("Preparing and filing
  Companies House accounts", §§9.1 and 9.3).
- **The small companies regime** ([s382](https://www.legislation.gov.uk/ukpga/2006/46/section/382), the
  same rules; [s383](https://www.legislation.gov.uk/ukpga/2006/46/section/383) for a small group): **£10.2
  million, £5.1 million and 50** for financial years beginning on or after 1 January 2016 (SI 2015/980),
  **£15 million, £7.5 million and 50** from 6 April 2025 (SI 2024/1303 reg 9). Audit exemption depends on
  qualifying as small ([s477](https://www.legislation.gov.uk/ukpga/2006/46/section/477), decided under
  s382(1)–(6)).
- **Excluded** (none may apply at any time in the year; you confirm it): a company excluded from the
  small companies regime ([s384](https://www.legislation.gov.uk/ukpga/2006/46/section/384): a public
  company; an authorised insurance company, banking company, e-money issuer, MiFID investment firm or
  UCITS management company, insurance market activity, a Master Trust scheme funder; a member of an
  ineligible group); an investment undertaking or financial holding undertaking, a credit institution
  (CRR firm) or insurance undertaking, or a charity
  ([s384B(1)](https://www.legislation.gov.uk/ukpga/2006/46/section/384B)); a parent company preparing
  group accounts under s399(4), or a company whose accounts are included in consolidated group accounts
  (s384B(2)). Audit exemption is lost too where members holding 10% or more ask for an audit
  ([s476](https://www.legislation.gov.uk/ukpga/2006/46/section/476)); where the company is excluded by
  [s478](https://www.legislation.gov.uk/ukpga/2006/46/section/478) (a public company, s478(a); a regulated
  firm, s478(b); a special register body or an employers' association, s478(c)); and where it was a group
  company at any time in the year, unless its group qualifies as small and was never ineligible in the year
  ([s479(1)](https://www.legislation.gov.uk/ukpga/2006/46/section/479)). A company dormant all
  period claims its own audit exemption instead
  ([s480](https://www.legislation.gov.uk/ukpga/2006/46/section/480)). It is dormant when it has no
  significant accounting transaction, which leaves out the shares its subscribers took, the registrar's
  fees and penalties for late accounts
  ([s1169(3)](https://www.legislation.gov.uk/ukpga/2006/46/section/1169); the books do not tell such a
  penalty from others, so they take one as a transaction). Companies House's separate form
  for dormant accounts is not covered.
- **The notes a micro-entity gives** (FRS 105 para 6.2, at the foot of the balance sheet):
  - the **average number of persons employed** in the year
    ([s411(1)](https://www.legislation.gov.uk/ukpga/2006/46/section/411), which applies to every company;
    the average by months of persons employed under contracts of service, s411(3)–(4); FRS 105 para 6A.2);
  - **advances and credits granted to directors and guarantees entered into on their behalf**
    ([s413](https://www.legislation.gov.uk/ukpga/2006/46/section/413)): of an advance or credit, its
    amount, an indication of the interest rate, its main conditions, and any amounts repaid, written off
    and waived (s413(3)); of a guarantee, its main terms, the most the company may have to pay and anything
    paid (s413(4)); the totals (s413(5)); every advance subsisting at any time in the year, whenever made
    (s413(7)). Money a director lent the company is not an advance granted to the director;
  - the **total of financial commitments, guarantees and contingencies not included in the balance
    sheet**, with the nature and form of any valuable security given, pension commitments apart, and
    commitments to group undertakings apart
    ([SI 2008/409 Sch 1 para 57](https://www.legislation.gov.uk/uksi/2008/409/schedule/1/paragraph/57)),
    the one note [reg 5A](https://www.legislation.gov.uk/uksi/2008/409/regulation/5A) keeps for a
    micro-entity;
  - **arrangements not reflected in the balance sheet**, their nature and business purpose
    ([s410A](https://www.legislation.gov.uk/ukpga/2006/46/section/410A); FRS 105 para 6A.1).

  The s413 and para 57 notes go at the foot of the balance sheet
  ([s472(1A)](https://www.legislation.gov.uk/ukpga/2006/46/section/472)). Accounting policies are not
  required (FRS 105 para 6.1 permits more than it asks, and more is given with regard to FRS 102 Section
  1A, para 1.3; WebFiling's help: "not required for micro accounts"): the app offers them in words, never
  adds them by itself. The micro-entity minimum accounting items are presumed in law to give a true and
  fair view ([s396(2A)](https://www.legislation.gov.uk/ukpga/2006/46/section/396)). The accounts state the
  rounding used (FRS 105 para 3.13(d)), and the particulars of s396(A1) (FRS 105 para 3.13A): the part
  of the United Kingdom it is registered in, its registered number, whether it is a public or private
  company and limited by shares or by guarantee, its registered office, and, where it is being wound up,
  that fact. Companies House: "You must include the company name and number" (the filing sheet's gate
  asks for the number). The other particulars are the owner's to confirm (where registered, the kind of
  company, not being wound up; a company being wound up is not covered); the registered office is given
  when the filing is recorded, and kept on it.
- **The statements on the balance sheet**, above the director's signature: that the company was
  entitled to exemption from audit ([s475(2)](https://www.legislation.gov.uk/ukpga/2006/46/section/475),
  s477); that the members have not required an audit under s476, and that the directors acknowledge their
  responsibilities for accounting records and the preparation of accounts (s475(3)), above the signature
  (s475(4)); that the accounts are prepared in accordance with the micro-entity provisions
  ([s414(3)(a)](https://www.legislation.gov.uk/ukpga/2006/46/section/414)); and, filed without the profit
  and loss account, that they are delivered in accordance with the provisions applicable to companies
  subject to the small companies regime ([s444(5)](https://www.legislation.gov.uk/ukpga/2006/46/section/444));
  a micro-entity need not also disclose that the profit and loss account is not delivered (s444(5A) does
  not apply to it, s444(5C)). The words are Companies House's
  ([Preparing and filing Companies House accounts](https://www.gov.uk/government/publications/filing-your-companies-house-accounts/life-of-a-company-part-1-accounts),
  §9.4 for the micro-entity statement, §11.1 for audit exemption; the same on GOV.UK's
  [Audit exemption for private limited companies](https://www.gov.uk/audit-exemptions-for-private-limited-companies)).
  The balance sheet is approved by the board and signed on its behalf by a director (s414(1)–(2)), the
  copy delivered stating the name of the director who signed it
  ([s444(6)](https://www.legislation.gov.uk/ukpga/2006/46/section/444); and s433 for copies published);
  WebFiling asks for the day of approval ("on or after the balance sheet date and must not be a date in
  the future") and the approving director's name, and that its statements be accepted
  ([WebFiling micro-entity accounts help](https://ewf.companieshouse.gov.uk/help/en/stdwf/microAccountsHelp.html)).
- **The form.** WebFiling's micro-entity help gives, in order: called up share capital not paid; fixed
  assets, with an optional breakdown into intangible assets, tangible assets and investments; current
  assets, with an optional breakdown into stocks, debtors, investments and cash at bank and in hand;
  prepayments and accrued income; creditors due within one year; net current assets (liabilities);
  creditors due after more than one year; provisions for liabilities; accruals and deferred income; total
  net assets (liabilities); capital and reserves (called up share capital, share premium account,
  revaluation reserve, other reserves, each "need not be disclosed separately"); the notes on guarantees
  and on advances and credits to directors; and comparatives, required "unless there is no prior
  accounting period". Its words for net current assets ("Total current assets less prepayments and
  accrued income…") read as an error: format 1 adds prepayments (C + D − E), as its abbreviated accounts
  help does. The help, which is undated, does not mention the average number of employees and shows no line
  for total assets less current liabilities (G of the format) or the profit and loss reserve: the sheet
  gives them, in the format's words. Companies House made the average number of employees compulsory in
  software filings in 2020 (its developer forum,
  ["Accounts: clarification of average number of employees requirement"](https://xmlforum.companieshouse.gov.uk/t/accounts-clarification-of-average-number-of-employees-requirement/510),
  as a specialist's review cited it; not fetched here). The live form was not seen, nor whether it works
  out any total itself: the app works the totals out from the rounded lines (F, G and K) either way.
- **How accounts are filed** (`ACCOUNTS_FILING_CHANNEL_RULES`, by the day of filing): WebFiling (and
  paper) take a micro-entity's accounts until **31 March 2028**; from **1 April 2028** every company files
  its accounts through commercial software, in iXBRL, the web and paper services closed for accounts, and
  a company claiming audit exemption gives a strengthened statement identifying the exemption and
  confirming it qualifies (Companies House,
  [update to accounts filing from April 2028](https://www.gov.uk/government/news/companies-house-update-to-accounts-filing-from-april-2028),
  23 October 2026; the statement is the new s475(2) of the
  [Economic Crime and Corporate Transparency Act 2023 s57](https://www.legislation.gov.uk/ukpga/2023/56/section/57),
  not in force when checked). The same announcement paused the requirement for small companies and
  micro-entities to file a profit and loss account (ECCTA 2023
  [s53](https://www.legislation.gov.uk/ukpga/2023/56/section/53) and
  [s54](https://www.legislation.gov.uk/ukpga/2023/56/section/54), not commenced) and kept filleted and
  abridged accounts. The joint HMRC and Companies House service for accounts and the Company Tax Return
  closed on 31 March 2026
  ([closure](https://www.gov.uk/guidance/closure-of-the-service-to-file-your-company-accounts-and-tax-return)).
- **Identity verification** (`IDENTITY_VERIFICATION`): a director's identity must be verified at
  Companies House from 18 November 2025 (ECCTA 2023), which does not stop accounts being filed; verifying
  the person who files (a presenter) is deferred to November 2027 at the earliest. WebFiling signs in with
  GOV.UK One Login and asks for the company's authentication code. From GOV.UK's Companies House
  identity verification guidance and ICAEW (August 2026), as a specialist's review cited them; not fetched
  here.

### The iXBRL file (a company's books)

The accounts as a file for software filing (FORMULAS.md §22, "The iXBRL file"; `shared/ixbrl.ts`). The
app makes the file; nothing here sends it to Companies House or HMRC.

- **What Companies House takes** (its Technical Interface Specification for accounts, version 6.3, 15
  December 2026): one self-contained Inline XBRL document whose first line is `<?xml version="1.0"?>`,
  tagged with an FRC taxonomy of 2022 to 2026. FRS 105 accounts "should use the FRS 102 entry point"
  and are marked as micro-entity accounts (`AccountingStandardsApplied`, `Micro-entities`).
- **Mandatory elements**, for the current period: the company's number and name; the balance sheet
  date; the date of approval; the director approving; dormant or not; the start and end of the period;
  its trading status; audited or unaudited; the accounts type; the accounting standards applied; the
  average number of employees (not for a dormant company that never traded: given here all the same). A
  dimension's default value is never reported, so a company that trades gives its trading status with
  no dimension.
- **Statements** an unaudited micro-entity's balance sheet needs, each checked for set phrases: section
  477 (section 480 when dormant), the members not requiring an audit, the directors' responsibilities,
  and the micro-entity provisions. Filed without a profit and loss account, the last must also say
  "small companies".
- **Taxonomies** (`FRC_TAXONOMIES`): the FRC suite of the year the period ends in, 2023 to 2026; a
  period ending earlier takes the 2023 suite. A new suite is one row, added once Companies House lists
  it and every tag in `TAGS` is found in its schemas. The 65 tags and dimensions used were found in all
  four suites on 24 December 2026.
- **HMRC** takes the accounts beside a CT600 with their profit and loss account, which can be put in. Its
  Joint Filing Validation Checks (3312) also make the legal form (`LegalFormEntity`, by a member of its
  dimension) and `DescriptionPrincipalActivities` mandatory, so that file waits for what the company did.
- **The period before** is given beside this one (FRS 105 para 3.7), so a file is not made while its
  balance sheet, or for HMRC its profit and loss account, is not known.
- **Checked with an XBRL processor**: files of every kind above pass Arelle 2.49's UK plug-in (HMRC's rules
  and the joint filing checks), with one exception. HMRC's style rule 5.3 wants a value below nothing only
  where the taxonomy's name for it has a word in brackets, and "Equity" and "Total assets less current
  liabilities" have none: a company with net liabilities is told so. The figures and signs are right, and
  the taxonomy has no other tag for them. The file has not been through Companies House's test service.

### Dividends and a director's salary (a company's books)

What the directors' papers and the salary and dividend arithmetic follow (FORMULAS.md §22, "Dividends
declared" and "Salary and dividends"; `analytics/director-pack.ts`).

- **Dividends.** Paid only out of profits available for the purpose (CA 2006
  [s830](https://www.legislation.gov.uk/ukpga/2006/46/section/830)); a member who knew, or had reasonable
  grounds to believe, that one was not must repay it
  ([s847](https://www.legislation.gov.uk/ukpga/2006/46/section/847)). Whether there are is settled by
  accounts, with their provisions and liabilities (s836(1)), Corporation Tax among them: so tax on the
  profits to the day that the books do not hold yet is taken off first. Under the model articles for private
  companies (SI 2008/3229 Sch 1 art 30) the directors may decide to pay an interim dividend, and the
  members declare a final one on the directors' recommendation. There has been no tax credit with a
  dividend since 6 April 2016, and no tax is taken off it.
- **Employer's (secondary) Class 1 NI, category A, and the Employment Allowance** (`EMPLOYER_NI_RULES`):

  | Tax year | Secondary threshold | Rate above it | Employment Allowance | Its limit on the year before's liability |
  |---|---|---|---|---|
  | 2024/25 | £9,100 a year (£758 a month) | 13.8% | £5,000 | less than £100,000 |
  | 2025/26 | £5,000 a year (£417 a month) | 15% | £10,500 | none |
  | 2026/27 | £5,000 a year (£417 a month) | 15% | £10,500 | none |
  | 2027/28 | £5,000 a year | 15% | £10,500 | none |

  The changes of 6 April 2025 are the National Insurance Contributions (Secondary Class 1 Contributions)
  Act 2025 ss1–3. The threshold was set until 5 April 2028, and Budget 2025 keeps it at £5,000 until
  April 2031. Years before 2024/25 and after 2027/28 are refused. A company whose only director is its
  only employee paid above the secondary threshold cannot claim the allowance: you say whether it can.
- **A director's own Class 1 NI** (`DIRECTOR_NI_LIMITS`) is worked out over the tax year, however often
  they are paid (Social Security (Contributions) Regulations 2001 reg 8(3)): 8% from £12,570 to £50,270
  and 2% above, the year's thresholds and not twelve months' ("Payroll", above, for the rates).
- **Rounding**: contributions to the nearest penny, a halfpenny or less left out (reg 12(1)).

### Corporation Tax (a company's books)

What the Corporation Tax computation worked out from the books follows (FORMULAS.md §22, "Corporation
Tax"; `analytics/corporation-tax.ts`, `shared/corporation-tax.ts`, `shared/ct600.ts`; the dated rows in
`src/shared/uk.ts`, "Companies: Corporation Tax"). It is prepared and checked here, and filed through
commercial software, never from the app. Each rule was read on legislation.gov.uk (the latest revised
text) or GOV.UK on 27 November 2026; Sources, below.

**Periods and the trading profit**

- A period begins when the company comes within the charge, for a UK resident company when it starts
  to carry on business ([CTA 2009 s9](https://www.legislation.gov.uk/ukpga/2009/4/section/9); HMRC's
  [CTM01410](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm01410): when it
  acquires a source of income), and ends on starting or ceasing to trade among other things
  ([s10(1)](https://www.legislation.gov.uk/ukpga/2009/4/section/10)), so a period with only interest
  before the trade is one of its own.
- Where a period of account does not coincide with an accounting period, profits and losses are
  apportioned "by reference to the number of days in the periods concerned"
  ([CTA 2009 s52](https://www.legislation.gov.uk/ukpga/2009/4/section/52)(3)). The Act gives no other
  method.
- No deduction for items of a capital nature ([s53](https://www.legislation.gov.uk/ukpga/2009/4/section/53)),
  for expenses not "incurred wholly and exclusively for the purposes of the trade"
  ([s54](https://www.legislation.gov.uk/ukpga/2009/4/section/54)), for "expenses in providing
  entertainment or gifts" ([s1298](https://www.legislation.gov.uk/ukpga/2009/4/section/1298)), or for the
  tax penalties and interest of [s1303](https://www.legislation.gov.uk/ukpga/2009/4/section/1303).
- **Pre-trading expenses** ([s61](https://www.legislation.gov.uk/ukpga/2009/4/section/61)): incurred
  within 7 years before the trade starts and deductible had they been incurred then, they are "treated
  as if they were incurred on the start date"; loan relationship debits are not (s61(3)), but may be
  treated as trading debits of the period the trade starts in by an election within 2 years
  ([s330](https://www.legislation.gov.uk/ukpga/2009/4/section/330)), not worked out here.
- **Management expenses** ([s1219](https://www.legislation.gov.uk/ukpga/2009/4/section/1219)) are only
  for a "company with investment business", one "whose business consists wholly or partly of making
  investments" ([s1218B](https://www.legislation.gov.uk/ukpga/2009/4/section/1218B)). HMRC's
  [CTM08070](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm08070): funds on
  deposit pending use do not normally make one ("the mere provision of cash at the bank pending its
  subsequent use is not the 'holding' of investments", EYL Trading). So a pre-trading company's
  expenses wait for the trade under s61, and are never set against its interest.
- **Loan relationships**: those for the trade give trading credits and debits
  ([s297](https://www.legislation.gov.uk/ukpga/2009/4/section/297)); the rest a non-trading profit or
  deficit ([s301](https://www.legislation.gov.uk/ukpga/2009/4/section/301)). A deficit may be claimed
  against the same period's profits or carried back ([s459](https://www.legislation.gov.uk/ukpga/2009/4/section/459),
  within 2 years, [s460](https://www.legislation.gov.uk/ukpga/2009/4/section/460)); unrelieved, it is
  carried forward and may be claimed against total profits of a later period
  ([s463G](https://www.legislation.gov.uk/ukpga/2009/4/section/463G)), or is set against non-trading
  profits where s463G is barred ([s463H](https://www.legislation.gov.uk/ukpga/2009/4/section/463H)). A
  deficit of a period beginning before 1 April 2017 goes only against non-trading profits
  ([s457](https://www.legislation.gov.uk/ukpga/2009/4/section/457); CT600 box 230).
- **Loan relationships between accounting periods**: where a period of account does not coincide with
  accounting periods, the amounts are apportioned on a time basis by default
  ([s307](https://www.legislation.gov.uk/ukpga/2009/4/section/307)(2A)–(2B), CTA 2010 s1172); the
  alternative, what accounts drawn up for each accounting period would recognise, applies only where
  time apportionment "would work unreasonably or unjustly" (s307(2C)). The app takes days, and the owner
  may choose the accrued basis.

**Rates and marginal relief** ([CTA 2010 Part 3A](https://www.legislation.gov.uk/ukpga/2010/4/part/3A),
inserted by FA 2021 Sch 1)

- Main rate 20% for FY 2015 and FY 2016, 19% for FY 2017 to FY 2022, 25% from FY 2023 (FA 2021
  [s6](https://www.legislation.gov.uk/ukpga/2021/26/section/6); FY 2024 to FY 2026 by F(No.2)A 2023 s5,
  F(No.2)A 2024 s12 and FA 2025 s13); the small profits rate 19% and the marginal relief fraction 3/200
  from FY 2023 are set by FA 2021 [s7](https://www.legislation.gov.uk/ukpga/2021/26/section/7) (F(No.2)A
  2023 s6, F(No.2)A 2024 s13, FA 2025 s14 for later years), CTA 2010 s18A and s18B providing for them. GOV.UK's [rates and allowances](https://www.gov.uk/government/publications/rates-and-allowances-corporation-tax/rates-and-allowances-corporation-tax)
  table agrees for FY 2023 to FY 2026. The rows before FY 2023 were taken from the Acts as cited and a
  search for FY 2015 (FA 2013 s6(1)); worth a check if an old period is ever worked out.
- The small profits rate applies when augmented profits "do not exceed the lower limit"
  ([s18A](https://www.legislation.gov.uk/ukpga/2010/4/section/18A)); marginal relief F × (U − A) × N ÷ A
  when they exceed it but not the upper limit ([s18B](https://www.legislation.gov.uk/ukpga/2010/4/section/18B));
  both are for a company that is not a close investment-holding company.
- Limits £50,000 and £250,000, divided by 1 + N associated companies, and for a period of less than 12
  months "proportionately reduced" ([s18D](https://www.legislation.gov.uk/ukpga/2010/4/section/18D)).
  HMRC: "strictly the calculation should be carried out by reference to the number of days in the short
  AP" ([CTM03930](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm03930)); the app
  uses the days in each financial year over that year's own days (366 in a leap year), as CTM03955
  does.
- A period in two financial years: profits are apportioned between them
  ([CTA 2009 s8(5)](https://www.legislation.gov.uk/ukpga/2009/4/section/8)) "on a time basis"
  ([CTA 2010 s1172](https://www.legislation.gov.uk/ukpga/2010/4/section/1172)). Where the limits differ,
  the parts are treated as separate periods, profits by the period's days and the limits by the days of
  each financial year ([CTM03640](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm03640),
  [CTM03955](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm03955), whose worked
  example the tests reproduce); where they do not, the period is not split.
- **Associated companies** ([s18E](https://www.legislation.gov.uk/ukpga/2010/4/section/18E)): associated
  "for any part of the accounting period" when one controls the other or both are under the same
  control (control as in [ss450](https://www.legislation.gov.uk/ukpga/2010/4/section/450)–451, s18E(4)–(5));
  one that "has not carried on a trade or business at any time in the accounting period" is left out, as
  is a passive holding company ([s18F](https://www.legislation.gov.uk/ukpga/2010/4/section/18F)). A
  relative's or spouse's company counts only where there is substantial commercial interdependence
  ([s18G](https://www.legislation.gov.uk/ukpga/2010/4/section/18G); HMRC's
  [CTM03750](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm03750)). Where a period
  runs over two financial years, the parts are treated separately in reducing the limits for associated
  companies, so one associated only in one part does not reduce the other's (CTM03955, CTM03640). The
  CT600 guide: box 326 counts companies associated "for any part of the accounting period", not this
  one; boxes 327 and 328 replace it for a period over two financial years when the limits changed or the
  numbers differ.
- **Augmented profits** ([s18L](https://www.legislation.gov.uk/ukpga/2010/4/section/18L)): taxable total
  profits plus exempt distributions of a qualifying kind from companies other than 51% group companies.
  Not tracked: taken as the taxable total profits.
- **Close investment-holding companies** ([s18N](https://www.legislation.gov.uk/ukpga/2010/4/section/18N)):
  a close company is one unless "throughout that period" it "exists wholly or mainly for one or more of
  the permitted purposes" (trading on a commercial basis; letting land to people not connected with it;
  holding or financing qualifying companies; and the like). The Act says nothing of a company before it
  trades. HMRC's [CTM60720](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm60720):
  a company "may exist for the purpose of carrying on a trade, even though in a particular accounting
  period it does not receive any trading income, or, indeed, actually carry on a trade. This would be
  exceptional", looking at what it actually does ([CTM60730](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm60730)).
  So a pre-trading company with interest only may be one: the app asks, and never decides. In the app's
  words: the test is the company's purpose, not whether it has sold anything yet; a company actively
  preparing to start its trade can pass, though HMRC treats that as exceptional; one that only held money
  on deposit is likely one (box 4 = 2).

**Capital allowances** ([CAA 2001](https://www.legislation.gov.uk/ukpga/2001/2/contents) Part 2)

- Expenditure by a person about to carry on a qualifying activity is treated as incurred on its first
  day ([s12](https://www.legislation.gov.uk/ukpga/2001/2/section/12)). That is not so when deciding whether
  it qualifies for a first-year allowance: "any effect of section 12 on the time at which it is to be
  treated as incurred is to be disregarded" ([s50](https://www.legislation.gov.uk/ukpga/2001/2/section/50)).
- **Owned in the period**: the annual investment allowance and first-year allowances need the plant owned
  "at some time during that chargeable period" ([s51A(1)(b)](https://www.legislation.gov.uk/ukpga/2001/2/section/51A),
  [s52(1)(b)](https://www.legislation.gov.uk/ukpga/2001/2/section/52)), and expenditure joins a pool only
  for a period in which it is owned ([s58(4)](https://www.legislation.gov.uk/ukpga/2001/2/section/58)). So
  plant sold before the trade starts gets no allowances.
- **Annual investment allowance**: £1,000,000 ([s51A(5)](https://www.legislation.gov.uk/ukpga/2001/2/section/51A)),
  "proportionately increased or reduced" for a period longer or shorter than a year (s51A(6)); history:
  £500,000 from 1 April 2014 ([FA 2014 s10](https://www.legislation.gov.uk/ukpga/2014/26/section/10), Sch 2),
  £200,000 from 1 January 2016 ([F(No.2)A 2015 s8](https://www.legislation.gov.uk/ukpga/2015/33/section/8)),
  £1,000,000 from 1 January 2019 ([FA 2019 s32](https://www.legislation.gov.uk/ukpga/2019/1/section/32),
  Sch 13), permanent from 1 April 2023 ([F(No.2)A 2023 s8](https://www.legislation.gov.uk/ukpga/2023/30/section/8)).
  The transitional rules for a period over a change are not worked out (refused). One allowance is
  shared by a group, or by companies under common control that are related
  ([s51C](https://www.legislation.gov.uk/ukpga/2001/2/section/51C), [s51E](https://www.legislation.gov.uk/ukpga/2001/2/section/51E),
  [s51G](https://www.legislation.gov.uk/ukpga/2001/2/section/51G)), allocated as they think fit:
  `books.aiaAllocated`. No AIA on cars ([s38B](https://www.legislation.gov.uk/ukpga/2001/2/section/38B),
  general exclusion 2).
- **Full expensing and the 50% allowance** ([s45S](https://www.legislation.gov.uk/ukpga/2001/2/section/45S),
  inserted by F(No.2)A 2023 s7, made permanent by [FA 2024 s1](https://www.legislation.gov.uk/ukpga/2024/3/section/1)):
  a company's expenditure from 1 April 2023, by the day it was in fact incurred even when that was before the
  trade started ([s50](https://www.legislation.gov.uk/ukpga/2001/2/section/50)), on plant "unused and not second-hand", 100% for main rate and
  50% for special rate ([s52](https://www.legislation.gov.uk/ukpga/2001/2/section/52)'s table), subject
  to [s46](https://www.legislation.gov.uk/ukpga/2001/2/section/46)'s exclusions (cars, plant for leasing).
  On a disposal, "the relevant proportion of the disposal value" is a balancing charge, not deducted from
  the pool ([s59A](https://www.legislation.gov.uk/ukpga/2001/2/section/59A); for 50%,
  [s59B](https://www.legislation.gov.uk/ukpga/2001/2/section/59B), the expenditure halved; GOV.UK,
  [disposing of an asset](https://www.gov.uk/guidance/disposing-an-asset-if-you-claimed-full-expensing-or-50-first-year-allowance)).
  The 40% allowance from 1 January 2026 for cases outside s45S ([s45U](https://www.legislation.gov.uk/ukpga/2001/2/section/45U),
  [FA 2026 s29](https://www.legislation.gov.uk/ukpga/2026/11/section/29)) and the super-deduction (FA 2021
  s9) are not covered.
- **Writing-down allowances**: main rate 18%, 14% for periods beginning on or after 1 April 2026
  ([s56](https://www.legislation.gov.uk/ukpga/2001/2/section/56)(1), [FA 2026 s28](https://www.legislation.gov.uk/ukpga/2026/11/section/28));
  special rate 6% from 1 April 2019, 8% before ([s104D](https://www.legislation.gov.uk/ukpga/2001/2/section/104D),
  [FA 2019 s31](https://www.legislation.gov.uk/ukpga/2019/1/section/31)). A period over the change takes
  X = 18 × BRD/CP + 14 × ARD/CP (or 8 and 6), "rounded up to the nearest second decimal place". For a
  period shorter or longer than a year the allowance is proportionately reduced or increased (s56(3)).
  A pool of £1,000 or less (pro rata) may be written off ([s56A](https://www.legislation.gov.uk/ukpga/2001/2/section/56A)).
- **Disposals**: the disposal value is "limited to the qualifying expenditure incurred by the person on
  its provision" ([s62](https://www.legislation.gov.uk/ukpga/2001/2/section/62)); a balancing allowance
  only in the final chargeable period ([s55(4)](https://www.legislation.gov.uk/ukpga/2001/2/section/55),
  [s65](https://www.legislation.gov.uk/ukpga/2001/2/section/65)), when the trade is permanently
  discontinued: not worked out.
- **The 50% allowance and the pool**: expenditure that had a first-year allowance is allocated to its
  pool only after that period's writing-down allowance ([s58](https://www.legislation.gov.uk/ukpga/2001/2/section/58)),
  so what is left of it is first written down the next period.
- **Short periods**: GOV.UK's [Capital allowances: accounting periods which are more or less than a
  year](https://www.gov.uk/guidance/capital-allowances-accounting-periods-which-are-more-or-less-than-a-year)
  scales the AIA, small pools and writing-down allowances (not first-year allowances); its 187-day example
  uses 187 ÷ 365 and claims £143.45 as £144 without a stated rule. The app keeps the penny; the CT600's
  boxes are rounded to the nearest pound.
- **Connected persons** ([s214](https://www.legislation.gov.uk/ukpga/2001/2/section/214)): "no annual
  investment allowance or first-year allowance" on the buyer's expenditure ([s217](https://www.legislation.gov.uk/ukpga/2001/2/section/217)),
  and its qualifying expenditure capped ([s218](https://www.legislation.gov.uk/ukpga/2001/2/section/218))
  at the seller's disposal value where the seller brings one in, otherwise the smallest of the market
  value, the seller's capital expenditure and a connected person's: the app takes the market value given
  (or the cost, asking for it). New plant the seller sells in the ordinary course of its business is
  excepted from s217 ([s230](https://www.legislation.gov.uk/ukpga/2001/2/section/230)): named, not worked
  out.

**Losses** ([CTA 2010 Part 4](https://www.legislation.gov.uk/ukpga/2010/4/part/4))

- A loss may be set against total profits of the period, interest included (s37(3)(a)), and carried
  back 12 months (s37(3)(b)) by claim within 2 years ([s37](https://www.legislation.gov.uk/ukpga/2010/4/section/37)),
  but only to a period in which the company carried on the trade (s37(6)): a first trading period's loss
  never goes back against pre-trading interest. An option, never made here.
- Losses of periods beginning before 1 April 2017 are carried forward against the same trade's profits
  automatically ([s45](https://www.legislation.gov.uk/ukpga/2010/4/section/45)); later ones may be
  claimed against total profits ([s45A](https://www.legislation.gov.uk/ukpga/2010/4/section/45A)), or
  where s45A is barred are set against the trade's profits ([s45B](https://www.legislation.gov.uk/ukpga/2010/4/section/45B)).
- Carried-forward losses and deficits are restricted to half the profits above a deductions allowance
  of £5 million ([s269ZB](https://www.legislation.gov.uk/ukpga/2010/4/section/269ZB),
  [s269ZD](https://www.legislation.gov.uk/ukpga/2010/4/section/269ZD), [s269ZR](https://www.legislation.gov.uk/ukpga/2010/4/section/269ZR),
  [s269ZW](https://www.legislation.gov.uk/ukpga/2010/4/section/269ZW)), which is the amount the company
  specifies in its return, nil if none: the app says so, and refuses losses beyond it.

**Tax on loans to participators** ([CTA 2010 s455](https://www.legislation.gov.uk/ukpga/2010/4/section/455)):
a close company's loan to a participator outstanding at the end of the period is charged at the rate for
the tax year it was made (`s455Rate`), relieved for what is repaid within 9 months after the period
([s458](https://www.legislation.gov.uk/ukpga/2010/4/section/458)), but not for a repayment matched with
money borrowed again ([s464ZA](https://www.legislation.gov.uk/ukpga/2010/4/section/464ZA); HMRC's
[CTM61630](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm61630),
[CTM61640](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm61640) and
[CTM61642](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm61642)). A return already
made that this makes wrong is to be told to HMRC within 3 months of finding out
([s464ZB](https://www.legislation.gov.uk/ukpga/2010/4/section/464ZB)); it goes in box 480 from the CT600A,
which the return needs while such a loan is outstanding at the period's end, and is payable with the
Corporation Tax even when that is nil.

**Dormant, and filing**: a company with no income and no business has no accounting period and no return
unless HMRC sends a notice ([Dormant for Corporation Tax](https://www.gov.uk/dormant-company/dormant-for-corporation-tax));
a company tells HMRC within 3 months of coming within the charge. HMRC's free online filing for company
tax returns closed on 31 March 2026: the CT600, with accounts and computations in iXBRL, goes through
commercial software. (Both as the UK corporate tax specialist's review of 27 November 2026 gave them; not
fetched again here.)

**The CT600**

- The current form is [Company Tax Return CT600 (2026) Version 3](https://www.gov.uk/government/publications/corporation-tax-company-tax-return-ct600-2015-version-3)
  (HMRC 04/26, for accounting periods starting on or after 1 April 2015); the box labels in
  `shared/ct600.ts` are verbatim from its PDF. The [Company Tax Return guide](https://www.gov.uk/guidance/the-company-tax-return-guide)
  says box 160 is for losses "that can only be set against trading profit", box 285 for carried-forward
  losses set against total profits, box 263 for carried-forward non-trading deficits from periods from 1
  April 2017; boxes 695 and 705 "the total allowances, including any Annual Investment Allowance"
  on each pool; boxes 327 and 328 replace 326 when the period straddles two financial years; box 4 is 0
  when no type applies (2: a close investment-holding company); box 3 is the 10-digit tax reference.
- The form prints ".00" against the profit, income and expenditure boxes (whole pounds) and pence
  against the tax boxes. HMRC's [COM130040](https://www.gov.uk/hmrc-internal-manuals/cotax-manual/com130040)
  and [CTM93220](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm93220) rule out
  rounding (to thousands) on the form; no text found says how the pence of a whole-pound box go, so the
  app rounds to the nearest pound and adds the totals from the rounded boxes.

**These are aids, not advice:** check every date with Companies House and HMRC, whose own records
(the company's page, its HMRC online account and notices) are the authority.

## Self Assessment

For 2025/26 on, the Self Assessment prep page is the return box by box (FORMULAS.md §20), on the
forms of `src/shared/saforms.ts`: the 2026 editions of the SA100, SA102, SA106, SA108 and SA110, for
2025–26. Box numbers and wording change between years, so each year's forms are a catalogue of
their own, worded as the form prints them, never as the notes do. HMRC's notes have errors the
forms do not: the SA150 notes say box 5 for small foreign dividends (the form: box 6), print last
year's split capital gains rates in their rough guide, and show an SA102 box 8.1 the form does not
have; the SA110 notes give the 2024/25 Plan 4 threshold (£31,395) where HMRC's calculation uses
£32,745. Earlier years keep the section-by-section prep. Check-if-you-need-to-file hints are
only hints; see [gov.uk/check-if-you-need-tax-return](https://www.gov.uk/check-if-you-need-tax-return).
**Everything on that page must be checked by you against your own documents before you submit.**

**New on the 2025–26 return** (the Income Tax (Additional Information) Regulations, SI 2025/84):
SA102 box 6 (director) and box 7 (close company) must be answered Yes or No; a director of a close
company gives its name, registration number, the dividends received from it (0 if none; they are
in TR 3 box 4 too) and the highest percentage shareholding in the year (boxes 7.1–7.4).
Self-employment pages gain start and end date questions. TR 3 box 6 takes foreign dividends only up
to £500 and only when total dividends are within it; above that they go on the Foreign page, where
Foreign Tax Credit Relief is claimed.

**Foreign tax on dividends** (`TREATY_DIVIDEND_RATE`, `TREATY_DIVIDEND_RATES` in `src/shared/uk.ts`):

- SA106 column C is "the lower of the foreign tax actually withheld and the amount of tax credit allowed under
  the terms of a DTA" (its notes). Tax over the treaty's rate gets no relief here: HS263's Example 1 credits £15 of
  £20 taken off a £100 Spanish dividend, and leaves the £5 to be recovered from Spain. A credit is also limited to
  what it would be had all reasonable steps been taken to pay less tax there (TIOPA 2010 s.33), and to the UK tax on
  the income (s.36).
- **15% is the usual rate for dividends held as an investment, not every treaty's**, so it is what the return assumes
  until you give the country's own. HMRC's Digest of Double Taxation Treaties and its Double Taxation Relief Manual
  list them.
- With no treaty, relief is for foreign tax that matches UK Income Tax, with no rate to hold it to.
- The SA106 notes allow no relief for taxed dividends from Antigua, Australia (franked ones), Belize, the Cayman
  Islands, Cyprus, Gambia, Guernsey, the Isle of Man, Jersey, Kiribati, Malaysia, Malta, Montserrat and Singapore.
  The app does not apply this list by itself: choose 0% for them.

**The calculation** (`src/shared/taxcalc.ts`, the year's rows in `uk.ts`): HMRC's online
calculation specification for 2025–26 ("Calculate Tax and NIC", v1.5.1a, and its payments on
account stage) sets the rounding: income boxes down to whole pounds, each band's tax down to the
penny, the High Income Child Benefit Charge and student loan down to whole pounds, the odd penny of
payments on account on the second. 2025/26 figures:

- Scottish bands (taxable income, after the personal allowance): starter 19% to £2,827, basic 20% to
  £14,921, intermediate 21% to £31,092, higher 42% to £62,430, advanced 45% to £125,140, top 48%. The
  Personal Savings Allowance turns on the UK limits for everyone.
  - **2026/27:** starter to £3,967 and basic to £16,956 (gross £16,537 and £29,526); the rest unchanged.
    On £40,000 of pay that is £31.75 less than 2025/26.
  - **2027/28** is proposed only (Scottish Budget, 3 December 2026: starter to £16,676 and basic to
    £30,117, gross). It waits for the Scottish Parliament's rate resolution, so it is not in the
    tables: the 2026/27 bands stand until then.
- [Gift Aid](https://www.gov.uk/donating-to-charity/gift-aid) uses the donation paid. For a payment
  tagged `gift-aid` and split across categories, only the charity lines go in TR 4 box 5. For example,
  £400 donated alongside £600 of tickets gives £400 in the box and £500 gross for the band extension.
- Marriage Allowance £1,260 (a 20% reducer for the one receiving it).
- Student loans through Self Assessment: Plan 1 £26,065, Plan 2 £28,470, Plan 4 £32,745 at 9%;
  Postgraduate Loan £21,000 at 6%; unearned income counts in full once over £2,000. No Plan 5
  repayments are due through the 2025/26 return (they start from April 2026).
- Class 4 NI: 6% on profits from £12,570 to £50,270, 2% above.
- **Class 4 beside a job** has a yearly maximum ([SI 2001/1004 reg 100](https://www.legislation.gov.uk/uksi/2001/1004/regulation/100)):
  Class 1 paid at its main rate comes off 6% of £37,700 (£2,262), and what is left is the most Class 4 at 6%.
  The rest of the profits over £12,570 pay 2%. You are liable for the full amount "in the first instance"
  (reg 100(6)), so HMRC may take it and owe the rest back. The Planning Lab counts the maximum.
- Capital gains tax: 18% and 24% on all gains from 6 April 2025 (`cgtRates`). 2024/25's rates changed
  on 30 October 2024: there is no return for that year here, and its tax is worked out on the Tax year page's Capital
  gains tab (`/tax/capital-gains?year=2024/25`, from `/api/cgt/2024-25`).
- Payments on account: none if the income tax and Class 4 left after tax taken off is under
  £1,000, or under 20% of the year's; capital gains tax and student loans never count. A balance
  under £3,000 coded out leaves none.

**Deadlines for a tax year's return** (`saDeadlines` in `src/shared/uk.ts`), the year ending on 5
April:

- **5 October** after the year: tell HMRC you need to send a return (register), if you have not
  sent one before. Registering later gives you a later date to send it by (3 months from HMRC's
  letter), but the tax is still due on 31 January.
- **31 October**: a paper return must reach HMRC.
- **30 December**: send it online by then to pay a bill through your tax code, if you already pay
  tax through PAYE and owe less than **£3,000** (`codingOutLimit`), with no part payment to get
  under it.
- **31 January**: send it online, and pay the tax you owe (with the first payment on account for
  the next year, if you make them).
- **31 July**: the second payment on account, if you make them.

**Correcting a return** (`saCorrectBy`, `oldestOpenTaxYear` in `src/shared/uk.ts`): within 12
months of the 31 January deadline, so a 2024/25 return can be corrected until **31 January 2027**.
Until then the year is still open: Settings → Data health lists the days no document covers back
to the start of the oldest open year, since its figures can still change what you send.
Overpayment relief can be claimed for 4 years after the year ends; the app does not use that.

**Savings interest** (`savingsReturnThreshold` in `src/shared/uk.ts`). Over £10,000 of
interest outside tax-free accounts, before allowances, needs a Self Assessment return.
At or below that amount, HMRC usually collects any tax through a tax code or Simple
Assessment. See [How you pay tax on savings interest](https://www.gov.uk/apply-tax-free-interest-on-savings/how-you-pay-tax-on-savings-interest).

**Dividends over the allowance** (`dividendsReturnThreshold`, `untaxedIncomeNoticeBy` in
`src/shared/uk.ts`):

- Up to **£10,000**: if you send a return, they go on it. If not, HMRC must hear of them after the
  tax year ends and **before 5 October**, by asking it to collect the tax through your tax code or
  by calling its helpline.
- Over £10,000: you must send a return. If you do not usually send one, register for Self
  Assessment by **5 October** after the tax year.
- Within the dividend allowance there is nothing to report.

## Sources

Checked 23 December 2026:

- GOV.UK, [Changes to tax rates for property, savings and dividend income: technical note](https://www.gov.uk/government/publications/changes-to-tax-rates-for-property-savings-and-dividend-income/change-to-tax-rates-for-property-savings-and-dividend-income-technical-note) (26 November 2025: the order of the personal allowance, how the kinds of income are stacked, where the property rates apply, finance cost relief, and a worked example, at Budget 2025's 22%) and [Income Tax: changes to tax rates for property and savings income](https://www.gov.uk/government/publications/income-tax-changes-to-tax-rates-for-property-and-savings-income/income-tax-changes-to-tax-rates-for-property-and-savings-income) (29 October 2026: 24%, 44% and 49% for 2027/28, to be legislated in Finance Bill 2026-27)
- gov.scot, [Scottish Income Tax rates and bands: 2026 to 2027](https://www.gov.scot/publications/scottish-income-tax-rates-and-bands/pages/2026-to-2027/) and [2027 to 2028](https://www.gov.scot/publications/scottish-income-tax-rates-and-bands/pages/2027-to-2028/) (proposed, with separate rates for property income)
- GOV.UK, [Business Asset Disposal Relief](https://www.gov.uk/business-asset-disposal-relief) (10%, 14% and 18% by the day of disposal)
- GOV.UK, [Work out your tapered annual allowance](https://www.gov.uk/guidance/pension-schemes-work-out-your-tapered-annual-allowance) (threshold and adjusted income), [Check if you have unused annual allowances](https://www.gov.uk/guidance/check-if-you-have-unused-annual-allowances-on-your-pension-savings) (three years, the earliest first) and [Money purchase annual allowance](https://www.gov.uk/guidance/money-purchase-annual-allowance-split-pension-input-periods) (£10,000, with no carry-forward)
- legislation.gov.uk, [FA 2004 s228A(3)–(7)](https://www.legislation.gov.uk/ukpga/2004/12/section/228A) and HMRC's [PTM055100](https://www.gov.uk/hmrc-internal-manuals/pensions-tax-manual/ptm055100): the current year's allowance first, then the earliest year's; an earlier year's own excess has already used up what came before it; a year counts only if you were a member of a scheme in it; a tapered year's unused amount is of its reduced allowance. The technical note above gives the starting rate for savings to those with "up to £17,570 of income not from savings or dividends", so rent uses it up. Both rules were also confirmed by the specialist review of this change
- legislation.gov.uk, [Finance Act 2026 s7](https://www.legislation.gov.uk/ukpga/2026/11/section/7) (property rates for 2027/28 as enacted: 22%, 42% and 47%, until Finance Bill 2026-27 raises them) and [s8](https://www.legislation.gov.uk/ukpga/2026/11/section/8) (Scottish and Welsh property rates)

Checked 24 December 2026 (companies: after an accountant's review of VAT schemes, iXBRL and dividends):

- [Arelle](https://arelle.org/) 2.49.0 with its UK plug-in (HMRC's rules and the Joint Filing Validation Checks, 3312 and 5.3 among them), on made-up accounts of every kind the file can hold, for periods ending in 2023 to 2026; the [FRC's schemas](https://xbrl.frc.org.uk/cd/2026-01-01/business/bus-2026-01-01.xsd) for those years (`LegalFormEntity`, its members, `DescriptionPrincipalActivities`)
- legislation.gov.uk, [CA 2006 s836](https://www.legislation.gov.uk/ukpga/2006/46/section/836) (a distribution is judged by the relevant accounts' profits, liabilities and provisions) and [VATA 1994 s6(4)](https://www.legislation.gov.uk/ukpga/1994/23/section/6) (an invoice or a payment before the supply is its tax point)

Checked 23 December 2026 (companies: VAT schemes, the iXBRL file, a director's salary):

- GOV.UK, [VAT Notice 733: Flat Rate Scheme for small businesses](https://www.gov.uk/guidance/flat-rate-scheme-for-small-businesses-vat-notice-733--2) (updated 18 December 2025; the paragraphs cited above) and [VAT Flat Rate Scheme](https://www.gov.uk/vat-flat-rate-scheme/how-much-you-pay) (the sectors: all 54 and the three with temporary rates compared with the table by script, no difference)
- GOV.UK, Rates and thresholds for employers [2024 to 2025](https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2024-to-2025), [2025 to 2026](https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2025-to-2026) and [2026 to 2027](https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027) (updated 1 December 2026); [Employment Allowance](https://www.gov.uk/claim-employment-allowance) (who may claim, a single director, £100,000 for 2024 to 2025 and earlier)
- legislation.gov.uk, National Insurance Contributions (Secondary Class 1 Contributions) Act 2025 [s1](https://www.legislation.gov.uk/ukpga/2025/11/section/1) (15%), [s2](https://www.legislation.gov.uk/ukpga/2025/11/section/2) (£5,000) and [s3](https://www.legislation.gov.uk/ukpga/2025/11/section/3) (£10,500, the £100,000 limit taken away); Social Security (Contributions) Regulations 2001 [reg 8](https://www.legislation.gov.uk/uksi/2001/1004/regulation/8) and [reg 12](https://www.legislation.gov.uk/uksi/2001/1004/regulation/12)
- GOV.UK, [Changes to the Class 1 secondary threshold from 6 April 2025](https://www.gov.uk/government/publications/changes-to-the-class-1-national-insurance-contributions-secondary-threshold-the-secondary-class-1-national-insurance-contributions-rate-and-the-empl) (£5,000 until 5 April 2028) and [Budget 2025: overview of tax legislation and rates](https://www.gov.uk/government/publications/budget-2025-overview-of-tax-legislation-and-rates-ootlar) (section 2.2: £5,000 from April 2028 until April 2031)
- Companies House, [Technical interface specifications](https://www.gov.uk/government/publications/technical-interface-specifications-for-companies-house-software) (accounts, version 6.3, 15 December 2026: the taxonomies, the mandatory elements, the statements and their phrases); the Financial Reporting Council's [FRS 102 entry points](https://xbrl.frc.org.uk/FRS-102/2026-01-01/FRS-102-2026-01-01.xsd) and the schemas they import, 2023 to 2026
- legislation.gov.uk, CA 2006 [s480](https://www.legislation.gov.uk/ukpga/2006/46/section/480), [s847](https://www.legislation.gov.uk/ukpga/2006/46/section/847) and [s1169](https://www.legislation.gov.uk/ukpga/2006/46/section/1169), the [model articles](https://www.legislation.gov.uk/uksi/2008/3229/schedule/1) (art 30) and [VATA 1994 s6](https://www.legislation.gov.uk/ukpga/1994/23/section/6); GOV.UK, [VAT Notice 731](https://www.gov.uk/guidance/vat-cash-accounting-scheme-notice-731) (paras 3.1, 6.1 and 6.4: joining and leaving). Not fetched: VAT Notice 700 section 14, and that the dividend tax credit ended on 6 April 2016

Checked 26 November 2026 (companies: periods and deadlines):

- legislation.gov.uk, [CA 2006 s391](https://www.legislation.gov.uk/ukpga/2006/46/section/391) (the default accounting reference date, s391(4); the first period more than 6 and not more than 18 months, s391(5)), [CA 2006 s392](https://www.legislation.gov.uk/ukpga/2006/46/section/392) (shortening and extending; never over 18 months, s392(5); not again within 5 years, s392(3)), [CA 2006 s442](https://www.legislation.gov.uk/ukpga/2006/46/section/442) (9 months for a private company; a first period over 12 months, s442(3); a shortened one, s442(4); extensions, s442(5)–(5A)), [CA 2006 s443](https://www.legislation.gov.uk/ukpga/2006/46/section/443) (counting months: the corresponding date, a month's end, February), [CA 2006 s853A](https://www.legislation.gov.uk/ukpga/2006/46/section/853A) (confirmation statements: 14 days after each 12-month review period)
- legislation.gov.uk, [CTA 2009 s9](https://www.legislation.gov.uk/ukpga/2009/4/section/9) and [s10](https://www.legislation.gov.uk/ukpga/2009/4/section/10) (when an accounting period begins and ends), [TMA 1970 s59D](https://www.legislation.gov.uk/ukpga/1970/9/section/59D) (the day after 9 months from the period's end; subject to s59E's instalments), [FA 1998 Sch 18 para 14](https://www.legislation.gov.uk/ukpga/1998/36/schedule/18/paragraph/14) (the CT600's filing date)
- legislation.gov.uk, [VAT Regulations 1995 reg 25](https://www.legislation.gov.uk/uksi/1995/2518/regulation/25) (periods and the month after), [reg 25A](https://www.legislation.gov.uk/uksi/1995/2518/regulation/25A) (additional time for electronic returns by direction, para (20)), [reg 50](https://www.legislation.gov.uk/uksi/1995/2518/regulation/50) (annual accounting: the last working day of the second month, para (2)(b)); [Small Companies Regulations 2008 Sch 1](https://www.legislation.gov.uk/uksi/2008/409/schedule/1) (the micro-entity balance sheet, Part 1 Section C)
- HMRC's manuals, [CTM01800](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm01800) (Corporation Tax due dates, with examples), [CTM92010](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm92010) (nine months and one day), [CTM93030](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm93030), [CTM93040](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm93040) (counting the months; 28 and 29 February) and [CTM93050](https://www.gov.uk/hmrc-internal-manuals/company-taxation-manual/ctm93050) (the filing date and its examples), [DMBM530020](https://www.gov.uk/hmrc-internal-manuals/debt-management-and-banking/dmbm530020) (VAT staggers 1–3, and monthly returns as stagger 0)
- GOV.UK, [Dormant for Corporation Tax](https://www.gov.uk/dormant-company/dormant-for-corporation-tax) ("Trading includes … getting interest"; a notice to deliver a return must be answered), [VAT Returns: deadlines](https://www.gov.uk/vat-returns/deadlines) (1 calendar month and 7 days, online), [VAT Annual Accounting Scheme: return and payment deadlines](https://www.gov.uk/vat-annual-accounting-scheme/return-and-payment-deadlines) (2 months; 1 month under 4 months), [Filing your company's confirmation statement](https://www.gov.uk/guidance/confirmation-statement-guidance) (the review period and 14 days)

Cited 26 November 2026 (companies: a company's ledger, its VAT rates and the micro-entity formats; and,
after review, blocked input tax, a director's VAT, reg 111, pre-incorporation costs, penalties and
connected persons' assets), from the legislation as known, not fetched again for this change, so worth
a check against the current text:

- legislation.gov.uk, [VATA 1994 s24](https://www.legislation.gov.uk/ukpga/1994/23/section/24) (input tax: supplies to the taxable person), [VAT Regulations 1995 reg 29](https://www.legislation.gov.uk/uksi/1995/2518/regulation/29) (the claim and the VAT invoice) and [reg 111](https://www.legislation.gov.uk/uksi/1995/2518/regulation/111) (VAT before registration and incorporation), [Value Added Tax (Input Tax) Order 1992 arts 5 and 7](https://www.legislation.gov.uk/uksi/1992/3222) (business entertainment; motor cars), [Companies Act 2006 s51](https://www.legislation.gov.uk/ukpga/2006/46/section/51) (pre-incorporation contracts), [CTA 2009 s1303](https://www.legislation.gov.uk/ukpga/2009/4/section/1303) (tax penalties and interest not deductible), [CAA 2001 ss214–218](https://www.legislation.gov.uk/ukpga/2001/2/part/2/chapter/17) (connected persons and plant: no annual investment allowance, qualifying cost capped, s217–218); GOV.UK, VAT Notice 700 (who can reclaim VAT)

- legislation.gov.uk, [VATA 1994 s2](https://www.legislation.gov.uk/ukpga/1994/23/section/2) (the standard rate), [s8](https://www.legislation.gov.uk/ukpga/1994/23/section/8) (the reverse charge on services received from abroad), [s29A](https://www.legislation.gov.uk/ukpga/1994/23/section/29A) and [Sch 7A](https://www.legislation.gov.uk/ukpga/1994/23/schedule/7A) (the reduced rate), [Finance (No. 2) Act 2010 s3](https://www.legislation.gov.uk/ukpga/2010/31/section/3) (20% from 4 January 2011); [SI 2013/3008](https://www.legislation.gov.uk/uksi/2013/3008) (the micro-entity formats inserted into SI 2008/409 Sch 1 Part 1 Section C); [CTA 2009 s53](https://www.legislation.gov.uk/ukpga/2009/4/section/53) (capital expenditure), [s1298](https://www.legislation.gov.uk/ukpga/2009/4/section/1298) (business entertainment); FRS 105 (the Financial Reporting Council's standard for the micro-entities regime); GOV.UK, VAT Notice 741A (place of supply of services)

Checked 27 November 2026 (companies: VAT returns):

- GOV.UK, [VAT Notice 700/12: how to fill in and submit your VAT Return](https://www.gov.uk/guidance/how-to-fill-in-and-submit-your-vat-return-vat-notice-70012) (section 3: each box, boxes 6 and 7's inclusions and exclusions, boxes 8 and 9 for Northern Ireland; para 4.2: cash accounting's boxes; para 4.6: reverse charges; para 6.6: correcting errors in boxes 1 and 4)
- GOV.UK, [VAT Notice 731: cash accounting scheme](https://www.gov.uk/guidance/vat-cash-accounting-scheme-notice-731) (paras 2.7–2.8: what the scheme excludes; para 3.2: VAT from before registration on the first return; paras 4.4–4.7: payments received and made)
- GOV.UK, [VAT Notice 741A: place of supply of services](https://www.gov.uk/guidance/vat-place-of-supply-of-services-notice-741a) (para 5.2: the reverse charge in boxes 1, 4, 6 and 7; para 5.7: reverse charge services and registration)
- GOV.UK, [VAT Notice 700: the VAT guide](https://www.gov.uk/guidance/vat-guide-notice-700) (para 5.4: services from abroad count towards taxable turnover; section 11: VAT before registration; para 15.12: the tax point of reverse charge services)
- GOV.UK, [VAT Notice 700/45: how to correct VAT errors](https://www.gov.uk/guidance/how-to-correct-vat-errors-and-make-adjustments-or-claims-vat-notice-70045) (sections 4.2–4.7: methods 1 and 2, the £10,000 and £50,000 limits and 1% of box 6, net value, deliberate errors, 4 years)
- GOV.UK, [Penalty points and penalties if you submit your VAT Return late](https://www.gov.uk/guidance/penalty-points-and-penalties-if-you-submit-your-vat-return-late) (periods from 1 January 2023, thresholds, £200, nil and repayment returns, frequency changes, exclusions) and [Remove penalty points you've received after submitting your VAT Return late](https://www.gov.uk/guidance/remove-penalty-points-youve-received-after-submitting-your-vat-return-late) (expiry after 24 or 25 months; periods of compliance)
- GOV.UK, [VAT registration: when to register](https://www.gov.uk/vat-registration/when-to-register) (the 12-month and 30-day tests; what taxable turnover is), [VAT Notice 700/1 supplement](https://www.gov.uk/government/publications/vat-notice-7001-should-i-be-registered-for-vat/vat-notice-7001-supplement--2) (registration and deregistration limits from 1 April 2010), [Cancel your VAT registration](https://www.gov.uk/register-for-vat/cancel-your-registration) (below £88,000)
- legislation.gov.uk, [VATA 1994 Sch 1](https://www.legislation.gov.uk/ukpga/1994/23/schedule/1) (registration; para 1(7): capital assets disregarded), [Finance Act 2021 Sch 24](https://www.legislation.gov.uk/ukpga/2021/26/schedule/24) (penalties for failure to make returns), [VAT Regulations 1995 reg 111](https://www.legislation.gov.uk/uksi/1995/2518/regulation/111) (VAT before registration)
- GOV.UK, [Check if you need to report errors in your VAT Return](https://www.gov.uk/guidance/check-if-you-need-to-report-errors-in-your-vat-return) (updated 8 September 2025: form VAT652 withdrawn; errors corrected on the next return, online or in writing), [How late payment penalties work if you pay VAT late](https://www.gov.uk/guidance/how-late-payment-penalties-work-if-you-pay-vat-late) (updated 10 July 2025: 3% at day 15, a further 3% at day 30, 10% a year from day 31), [Cancel your VAT registration](https://www.gov.uk/register-for-vat/cancel-your-registration) (the final return; stock and assets over £1,000)
- legislation.gov.uk, [VAT Regulations 1995 reg 57](https://www.legislation.gov.uk/uksi/1995/2518/regulation/57) (cash accounting: the day payment is made or received), [reg 58](https://www.legislation.gov.uk/uksi/1995/2518/regulation/58) (joining at £1,350,000, from 1 April 2007 by SI 2007/768; the supplies excluded), [reg 82](https://www.legislation.gov.uk/uksi/1995/2518/regulation/82) (the time of supply of services received from abroad), [VATA 1994 Sch 1 para 4](https://www.legislation.gov.uk/ukpga/1994/23/schedule/1/paragraph/4) (cancelling: the year "then beginning"); HMRC's manuals [VIT13400](https://www.gov.uk/hmrc-internal-manuals/vat-input-tax/vit13400) (supplies to the employer when it meets the full cost) and VATTOS9450 (the reverse charge's time of supply; cited after the specialist's review, not fetched)
- Not found in HMRC's current guidance: how the pence of boxes 6–9 are dropped (the Making Tax Digital API takes numbers with zero decimals); a reverse charge's timing rests on reg 82, not Notice 731

Checked 27 November 2026 (companies: a period's accounts):

- The Financial Reporting Council, [FRS 105, September 2024](https://media.frc.org.uk/documents/FRS_105_September_2024_Redacted_edition_zZFkzvN.pdf): para 2.24 (the accrual basis), paras 3.7, 3.10 and 3.13(d) (comparatives; the level of rounding stated), Section 8 paras 8.11–8.13 (changes in estimate) and 8.16–8.17 (prior period errors), Section 12 paras 12.14–12.21 and 12.26–12.27 (property, plant and equipment: components, depreciation, changes in estimate, derecognition), Section 13 paras 13.4–13.13 (intangible assets: internally generated, useful life, amortisation), para 14.2 (goodwill), Sections 16 and 22 (provisions; impairment)
- legislation.gov.uk, [CA 2006 s830](https://www.legislation.gov.uk/ukpga/2006/46/section/830) (distributions out of profits available), [ss836–838](https://www.legislation.gov.uk/ukpga/2006/46/section/836) (the relevant accounts), [s454](https://www.legislation.gov.uk/ukpga/2006/46/section/454) (voluntary revision of defective accounts), [s610](https://www.legislation.gov.uk/ukpga/2006/46/section/610) (share premium)
- Companies House's online filing of micro-entity accounts in whole pounds: as an accountant's review of this slice said, not fetched then. That the form works its totals out from what is entered is unverified: no source read establishes it, and the app works F, G and K out from the rounded lines itself. Its WebFiling help, read on 27 November 2026 ("Filing the accounts" above), lists net current assets and total net assets as headings and no line for total assets less current liabilities

Checked 27 November 2026 (companies: filing the accounts), each link in "Filing the accounts (a
company's books)" above: legislation.gov.uk's revised text of CA 2006 ss382–384B, 396, 410A, 411, 413,
414, 444, 472, 475–478 (up to date to 25 November 2026), SI 2008/409 reg 5A and Sch 1 para 57, SI
2024/1303 as made (regs 1–3 and 9), and ECCTA 2023 ss53–57 (prospective but for regulation-making
powers); FRS 105 (September 2024) paras 1.3, 3.2, 3.7, 3.10, 3.13–3.14, 6.1–6.2 and 6A.1–6A.5; Companies
House's WebFiling micro-entity accounts help, "Preparing and filing Companies House accounts" (updated 23
October 2026, §§9.1–9.4, 10, 11 and 11.1) and its news of 23 October 2026; GOV.UK's "Audit exemption for
private limited companies" and the closure of the joint filing service.

Checked 23 December 2026 (Capital Gains Tax on shares):

- legislation.gov.uk, TCGA 1992 [s1H](https://www.legislation.gov.uk/ukpga/1992/12/section/1H), [s1I](https://www.legislation.gov.uk/ukpga/1992/12/section/1I), [s1K](https://www.legislation.gov.uk/ukpga/1992/12/section/1K), [s16](https://www.legislation.gov.uk/ukpga/1992/12/section/16), [s38](https://www.legislation.gov.uk/ukpga/1992/12/section/38), [s104](https://www.legislation.gov.uk/ukpga/1992/12/section/104), [s105](https://www.legislation.gov.uk/ukpga/1992/12/section/105) and [s106A](https://www.legislation.gov.uk/ukpga/1992/12/section/106A); [TMA 1970 s8C](https://www.legislation.gov.uk/ukpga/1970/9/section/8C); [ISA Regulations 1998 reg. 34](https://www.legislation.gov.uk/uksi/1998/1870/regulation/34); [Offshore Funds (Tax) Regulations 2009 reg. 94](https://www.legislation.gov.uk/uksi/2009/3001/regulation/94) and [reg. 99](https://www.legislation.gov.uk/uksi/2009/3001/regulation/99); [Finance Act 2025 s7](https://www.legislation.gov.uk/ukpga/2025/8/section/7) and [Sch. 1](https://www.legislation.gov.uk/ukpga/2025/8/schedule/1)
- HMRC, [HS284 Shares and Capital Gains Tax 2026](https://www.gov.uk/government/publications/shares-and-capital-gains-tax-hs284-self-assessment-helpsheet/hs284-shares-and-capital-gains-tax-2026) and its [Example 3](https://assets.publishing.service.gov.uk/media/69c14ad87e02b81c0d1c7669/HS284-Example-3-2026.pdf); [CG51560](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg51560), [CG57707](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg57707) and [CG78310](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg78310); the SA108 notes 2026 (below)
- GOV.UK, [Capital Gains Tax rates and allowances](https://www.gov.uk/guidance/capital-gains-tax-rates-and-allowances), [Budget 2026, Annex A](https://www.gov.uk/government/publications/budget-2026-overview-of-tax-legislation-and-rates-ootlar/annex-a-rates-and-allowances) (18%, 24% and £3,000 in 2026/27 and 2027/28), [Work out your Capital Gains Tax adjustment for 2024 to 2025](https://www.gov.uk/guidance/work-out-your-capital-gains-tax-adjustment-for-the-2024-to-2025-tax-year) and [Capital losses](https://www.gov.uk/capital-gains-tax/losses)

Checked 30 December 2026 (corporate actions and transfers between spouses):

- legislation.gov.uk, TCGA 1992 [s42](https://www.legislation.gov.uk/ukpga/1992/12/section/42), [s58](https://www.legislation.gov.uk/ukpga/1992/12/section/58), [s122](https://www.legislation.gov.uk/ukpga/1992/12/section/122), [s126](https://www.legislation.gov.uk/ukpga/1992/12/section/126), [s127](https://www.legislation.gov.uk/ukpga/1992/12/section/127), [s128](https://www.legislation.gov.uk/ukpga/1992/12/section/128), [s129](https://www.legislation.gov.uk/ukpga/1992/12/section/129), [s130](https://www.legislation.gov.uk/ukpga/1992/12/section/130), [s135](https://www.legislation.gov.uk/ukpga/1992/12/section/135), [s137](https://www.legislation.gov.uk/ukpga/1992/12/section/137) and [s192](https://www.legislation.gov.uk/ukpga/1992/12/section/192); [TMA 1970 s8C](https://www.legislation.gov.uk/ukpga/1970/9/section/8C)
- HMRC, HS285 Share reorganisations, company takeovers and Capital Gains Tax 2026 (Examples 2, 3, 5, 6 and 7) and HS281 Capital Gains Tax, civil partners and spouses 2026 ([helpsheets](https://www.gov.uk/government/collections/self-assessment-helpsheets-capital-gains)); [CG57835](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg57835), [CG57847](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg57847), [CG57705](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg57705), [CG51700](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg51700), [CG22200](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg22200) and [CG51555](https://www.gov.uk/hmrc-internal-manuals/capital-gains-manual/cg51555)

Checked 26 November 2026 (companies: a director's loan):

- legislation.gov.uk, [CTA 2010 s455](https://www.legislation.gov.uk/ukpga/2010/4/section/455) (the charge at the dividend upper rate of the tax year the loan is made; due under TMA 1970 s59D the day after 9 months from the end of the accounting period), [CTA 2010 s458](https://www.legislation.gov.uk/ukpga/2010/4/section/458) (relief on repayment or release: a claim within 4 years of the end of the financial year of repayment, given no sooner than 9 months after the end of its accounting period), [ITTOIA 2005 s415](https://www.legislation.gov.uk/ukpga/2005/5/section/415) (a loan released taxed as the participator's income), [Finance Act 2016 s50](https://www.legislation.gov.uk/ukpga/2016/24/section/50) (25% replaced by the dividend upper rate, for loans made on or after 6 April 2016), [CTA 2010 s464ZA](https://www.legislation.gov.uk/ukpga/2010/4/section/464ZA) (repayments matched to new borrowing: £5,000 or more each way within 30 days; £15,000 owed with arrangements; not where the repayment is taxed as income, s464ZA(6)), [Finance Act 2025 s81](https://www.legislation.gov.uk/ukpga/2025/8/section/81) (ss464C–D re-enacted as ss464ZA–ZB, treated as in force from 30 October 2024; s464B repealed), [ITEPA 2003 s180](https://www.legislation.gov.uk/ukpga/2003/1/section/180) and [Finance Act 2014 s22](https://www.legislation.gov.uk/ukpga/2014/26/section/22) (the £10,000 threshold from 2014/15, £5,000 before)
- GOV.UK, [Tax on dividends](https://www.gov.uk/tax-on-dividends) and the [Budget 2025 overview, Annex A: rates and allowances](https://www.gov.uk/government/publications/budget-2025-overview-of-tax-legislation-and-rates-ootlar/annex-a-rates-and-allowances) (2026/27 dividend rates: 10.75%, 35.75%, 39.35%), the dividend upper rate s455 follows

Checked 30 December 2026 (foreign tax on dividends):

- HMRC, [SA106 Foreign 2026 notes](https://assets.publishing.service.gov.uk/media/69bbd6144c478213a823ce14/SA106_Notes_2026.pdf) (column C; "Dividends from foreign companies"), [HS263 Relief for foreign tax paid 2026](https://www.gov.uk/government/publications/calculating-foreign-tax-credit-relief-on-income-hs263-self-assessment-helpsheet/relief-for-foreign-tax-paid-2026-hs263) (Examples 1 and 3) and the [Digest of Double Taxation Treaties](https://www.gov.uk/government/publications/double-taxation-treaties-territory-residents-with-uk-income)
- legislation.gov.uk, [TIOPA 2010 s.33](https://www.legislation.gov.uk/ukpga/2010/8/section/33) and [s.36](https://www.legislation.gov.uk/ukpga/2010/8/section/36)

Checked 25 November 2026 (the 2025–26 return):

- HMRC, [SA100 Tax Return 2026](https://assets.publishing.service.gov.uk/media/69c14d07cfa346b9d4704a8d/SA100-2026.pdf), the SA150 notes, [SA102 Employment 2026 and its notes](https://www.gov.uk/government/publications/self-assessment-employment-sa102), [SA106 Foreign 2026 notes](https://assets.publishing.service.gov.uk/media/69bbd6144c478213a823ce14/SA106_Notes_2026.pdf), [SA108 Capital Gains 2026 notes](https://assets.publishing.service.gov.uk/media/6a02e5df4fb0713aa63ea77c/SA108-Notes-2026.pdf), [SA110 Tax calculation summary 2026](https://assets.publishing.service.gov.uk/media/69c4fc1123fcbcd838a6f6e8/SA110-2026.pdf) and [its notes](https://assets.publishing.service.gov.uk/media/69c4fc274a06660f0854422a/SA110-Notes-2026.pdf)
- HMRC, [Calculate Tax and NIC, MTR v1.5.1a](https://assets.publishing.service.gov.uk/media/69c26e8dcfa346b9d4704b3f/Calculate_Tax_and_NIC_MTR_version_1.5.1a.odt) and [Payments on Account, stage 13](https://assets.publishing.service.gov.uk/media/699315137149b335a315b487/Payments_on_Account__Stage_13__Tax_and_NIC_calculation_version_1.0.0a.odt) (the online calculation, 2025–26)
- HMRC, [HS263 Relief for foreign tax paid 2026](https://www.gov.uk/government/publications/calculating-foreign-tax-credit-relief-on-income-hs263-self-assessment-helpsheet/relief-for-foreign-tax-paid-2026-hs263)
- GOV.UK, [Scottish Income Tax 2025 to 2026](https://www.gov.uk/scottish-income-tax/2025-to-2026-tax-year), [Previous annual repayment thresholds](https://www.gov.uk/guidance/previous-annual-repayment-thresholds), [Tell HMRC about a student loan in your tax return](https://www.gov.uk/guidance/tell-hmrc-about-a-student-loan-in-your-tax-return), [Rates and allowances: National Insurance contributions](https://www.gov.uk/government/publications/rates-and-allowances-national-insurance-contributions/rates-and-allowances-national-insurance-contributions), [Capital Gains Tax rates and allowances](https://www.gov.uk/guidance/capital-gains-tax-rates-and-allowances), [Adjusted net income](https://www.gov.uk/guidance/adjusted-net-income)
- legislation.gov.uk, [ITA 2007 s.25](https://www.legislation.gov.uk/ukpga/2007/3/section/25) (allowances set where they save most tax), [TMA 1970 s.59A](https://www.legislation.gov.uk/ukpga/1970/9/section/59A) (payments on account)

Checked 3 October 2026:

- GOV.UK, [Correct a Self Assessment tax return](https://www.gov.uk/self-assessment-tax-returns/corrections) (within 12 months of the deadline: by 31 January 2027 for 2024/25; overpayment relief up to 4 years after the year)

Checked 1 October 2026:

- GOV.UK, [Self Assessment tax returns: deadlines](https://www.gov.uk/self-assessment-tax-returns/deadlines) (5 October, 31 October, 30 December, 31 January, 31 July)
- GOV.UK, [Pay your Self Assessment tax bill: through your tax code](https://www.gov.uk/pay-self-assessment-tax-bill/through-your-tax-code) (under £3,000, online by 30 December, already paying through PAYE)

- GOV.UK, [Rates and thresholds for employers 2026 to 2027](https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027) (Class 1 NI thresholds and rates, emergency tax code)
- GOV.UK, [Tax on dividends: how to report tax on dividends](https://www.gov.uk/tax-on-dividends/how-to-report-tax-on-dividends) (up to £10,000 through your tax code by 5 October; over £10,000 a return, registering by 5 October; 2026/27 dividend rates 10.75%, 35.75%, 39.35%)

Checked 2 November 2026:

- GOV.UK, [Budget 2026: overview of tax legislation and rates](https://www.gov.uk/government/publications/budget-2026-overview-of-tax-legislation-and-rates-ootlar/budget-2026-overview-of-tax-legislation-and-rates-ootlar) (cash ISA limit kept at £20,000, savings and property rates 24%, 44%, 49% from 2027/28, LISA over-cap charge 20% from 29 October 2026, First Time Buyer ISA from April 2029) and its [Annex A: rates and allowances](https://www.gov.uk/government/publications/budget-2026-overview-of-tax-legislation-and-rates-ootlar/annex-a-rates-and-allowances)

Checked 29 September 2026:

- GOV.UK, [The new State Pension: what you'll get](https://www.gov.uk/new-state-pension/what-youll-get) and [Over 12 million pensioners to receive £575 State Pension boost](https://www.gov.uk/government/news/over-12-million-pensioners-to-receive-575-state-pension-boost) (£241.30 a week from April 2026)
- GOV.UK, [State Pension age timetable](https://www.gov.uk/government/publications/state-pension-age-timetable/state-pension-age-timetable)
- GOV.UK, [Income Tax rates and allowances for current and past years](https://www.gov.uk/government/publications/rates-and-allowances-income-tax/income-tax-rates-and-allowances-current-and-past)
- GOV.UK, [Budget 2025: overview of tax legislation and rates](https://www.gov.uk/government/publications/budget-2025-overview-of-tax-legislation-and-rates-ootlar/budget-2025-overview-of-tax-legislation-and-rates-ootlar) (freezes to 2030/31, savings and property rates from 2027/28, dividend rates from 2026/27, cash-ISA limit, salary sacrifice)
- GOV.UK, [Pension schemes rates and allowances](https://www.gov.uk/government/publications/rates-and-allowances-pension-schemes/pension-schemes-rates) and [Work out your tapered annual allowance](https://www.gov.uk/guidance/pension-schemes-work-out-your-tapered-annual-allowance)
- GOV.UK, [Individual Savings Accounts](https://www.gov.uk/individual-savings-accounts), [Lifetime ISA](https://www.gov.uk/lifetime-isa) and [withdrawing from a Lifetime ISA](https://www.gov.uk/lifetime-isa/withdrawing-money-from-your-lifetime-isa)
- GOV.UK, [First Time Buyer ISA: consultation](https://www.gov.uk/government/consultations/first-time-buyer-isa-consultation/first-time-buyer-isa-consultation)
- GOV.UK, [High Income Child Benefit Charge](https://www.gov.uk/child-benefit-tax-charge) and [Child Benefit rates and allowances](https://www.gov.uk/government/publications/rates-and-allowances-tax-credits-child-benefit-and-guardians-allowance/tax-credits-child-benefit-and-guardians-allowance)
- GOV.UK, [Tax on savings interest: how much is tax-free](https://www.gov.uk/apply-tax-free-interest-on-savings/how-much-is-tax-free)
- GOV.UK, [Tax-free allowances on property and trading income](https://www.gov.uk/guidance/tax-free-allowances-on-property-and-trading-income)
- GOV.UK, [Capital Gains Tax: work out if you need to pay](https://www.gov.uk/capital-gains-tax/work-out-need-to-pay) and [allowances](https://www.gov.uk/capital-gains-tax/allowances)
- GOV.UK, [Who must send a tax return](https://www.gov.uk/self-assessment-tax-returns/who-must-send-a-tax-return). It no longer lists a £10,000 savings-income threshold, so the Self Assessment page does not claim one.
- Bank of England, [PRA confirms FSCS deposit limit to be increased to £120,000 from 1 December](https://www.bankofengland.co.uk/news/2025/november/pra-confirms-fscs-deposit-limit-to-be-increased-to-120000-from-1-december)

Earlier:

- GOV.UK, [Cash ISA limit reduction](https://www.gov.uk/government/publications/reduction-in-the-cash-individual-savings-account-isa-limit/cash-individual-savings-account-isa-limit-reduction)
- GOV.UK, [ISA reform 2027: anti-circumvention rules factsheet](https://www.gov.uk/government/publications/fiscal-events-2026-factsheets/isa-reform-2027-anti-circumvention-rules-factsheet)
- FSCS, [Deposit protection limit rising to £120,000](https://www.fscs.org.uk/industry-resources/deposit-limit-change-stakeholder-materials/)
- FSCS press release, [FSCS welcomes higher deposit protection limit of £120,000](https://www.fscs.org.uk/media/press/2025/nov/fscs-welcomes-higher-deposit-protection-limit-of-120000--giving-people-confidence-their-money-is-protected/)
- AJ Bell, [HMRC confirms new ISA will replace Lifetime ISA for first-time buyers only](https://www.ajbell.co.uk/group/news/hmrc-confirms-new-isa-will-replace-lifetime-isa-first-time-buyers-only)
- Fidelity, [2026/2027 tax allowances, what's changed?](https://www.fidelity.co.uk/markets-insights/personal-finance/personal-finance/20262027-tax-allowances-whats-changed/)
- Historic allowances: HMRC rates and allowances pages for each year

Checked 27 November 2026 (companies: Corporation Tax): each link in "Corporation Tax (a company's
books)" above, on legislation.gov.uk (the latest revised text), GOV.UK and HMRC's Company Taxation,
Capital Allowances and Company Tax manuals; the CT600 (2026) Version 3 PDF
(<https://assets.publishing.service.gov.uk/media/69c543424a06660f085442bd/ct600.pdf>) for the box
labels.
