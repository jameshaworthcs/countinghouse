// The "check everything yourself" disclaimers every return the app prepares carries (CLAUDE.md,
// "Invariants"): Self Assessment for you, and a company's VAT return, Corporation Tax return and
// accounts filed at Companies House. Shared by the server (its CSV
// exports, its responses) and the web app (`components/CheckEverything.tsx`).

/** The heading the disclaimer is shown under. */
export const CHECK_EVERYTHING_TITLE = 'You must check everything before you submit';

export const SA_DISCLAIMER =
  'This page gathers figures from your own data to help you fill in your Self Assessment return. It is not tax advice and it can be incomplete or wrong: bank data shows net pay, may miss interest paid into accounts you have not imported, and cannot know which donations were Gift Aided. Check every figure against your P60, P11D, bank interest statements, pension and dividend statements before you submit. You are responsible for your return.';

export const CGT_DISCLAIMER =
  'These gains and losses are worked out from the trades in your records to help you prepare your return. They are not tax advice and can be incomplete or wrong: they are only as good as the trades imported, the holdings from before them that you gave and the exchange rates recorded, and they do not work out crypto, loan notes, or any relief, and know of a takeover, a demerger, capital paid back or a transfer to a spouse or civil partner only from what your platforms or you record. HMRC wants the computations with the return. Check every disposal against your contract notes and statements before you submit. You are responsible for your return.';

/** Beside what selling some of a holding would realise. */
export const CGT_NOT_ADVICE = 'Arithmetic on your records, not advice: what these holdings would gain or lose at their last known price, against what is left of this tax year’s exempt amount. It says nothing of whether to sell.';

export const VAT_RETURN_DISCLAIMER =
  'These boxes are worked out from the company’s books to help you prepare its VAT return. They are not tax advice and can be incomplete or wrong: they are only as good as the coding of every payment, and an invoice not paid yet is in them only when the books have it. Nothing here is sent to HMRC. Check every box against the company’s records, invoices and bank statements before you submit it through your Making Tax Digital software. The company is responsible for its return.';

export const CT_DISCLAIMER =
  'This computation and these CT600 boxes are worked out from the company’s books to help you prepare its Company Tax Return. They are not tax advice and can be incomplete or wrong: they are only as good as the coding of every payment, they make the default choices described (claims the company may make differently), and much of Corporation Tax is not covered here (cars, intangible assets, chargeable gains, group relief, qualifying donations, R&D and other reliefs). Tax on a director’s loan (s455, box 480) is worked out from the books, with repayments matched to money borrowed again within 30 days, but not where borrowing again was arranged beforehand (s464ZA(3)). Nothing here is sent to HMRC. Check every figure against the company’s accounts and records, and the computation your filing software or accountant produces, before you submit. The company is responsible for its return.';

export const FILING_DISCLAIMER =
  'This sheet is worked out from the company’s books, and the notes and answers you give, to help you prepare its micro-entity accounts for Companies House. It is not accounting or legal advice and can be incomplete or wrong: it is only as good as the coding of every payment, it cannot know of directors, guarantees, commitments or arrangements outside these books, and whether the company qualifies turns on facts only you know. Nothing here is sent to Companies House. Check every figure, note and statement against the company’s records before the directors approve the accounts and you file them. The directors are responsible for the accounts.';

export const DIVIDEND_DISCLAIMER =
  'This document is made from the dividend recorded and the company’s books, to help its directors keep their papers. It is not legal, tax or accounting advice and can be incomplete or wrong: the reserves are only as good as the books on the day, and the company’s own articles may ask for more. Check every name, share and figure before a director signs it. The directors are responsible for paying a dividend only out of profits available for distribution (Companies Act 2006 s830).';

/** What the salary and dividend model is, on everything that shows it. */
export const SALARY_DIVIDEND_LABEL = 'arithmetic on your inputs, not tax advice';
