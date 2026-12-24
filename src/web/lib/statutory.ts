// Which amounts in a sentence about a rule are the rule's own (the £20,000 ISA allowance), and so
// stay readable in privacy mode. They are the dated tables of shared/uk.ts, never a list kept here.

import {
  AIA_LIMITS,
  BENEFICIAL_LOAN_THRESHOLDS,
  codingOutLimit,
  COMPANY_SIZE_RULES,
  CT_RATES,
  EMPLOYER_NI_RULES,
  FSCS_DEPOSIT_LIMITS,
  paymentsOnAccountThreshold,
  reliefAtSourceMinimum,
  SMALL_POOLS_LIMIT,
  TAX_YEAR_PARAMS,
  VAT_CASH_ACCOUNTING_RULES,
  VAT_DEREGISTRATION_ASSETS_RULES,
  VAT_ERROR_CORRECTION_RULES,
  VAT_FLAT_RATE_RULES,
  VAT_REGISTRATION_THRESHOLDS,
} from '../../shared/uk';

/** Below this a table's number is a rate, an age or a count of months as often as an amount. */
const LEAST = 100;

const amounts = new Set<number>();
const collect = (v: unknown): void => {
  if (typeof v === 'number') {
    if (v >= LEAST) amounts.add(v);
  } else if (v && typeof v === 'object') Object.values(v).forEach(collect);
};
collect([TAX_YEAR_PARAMS, FSCS_DEPOSIT_LIMITS, paymentsOnAccountThreshold, codingOutLimit, reliefAtSourceMinimum, BENEFICIAL_LOAN_THRESHOLDS, COMPANY_SIZE_RULES, VAT_REGISTRATION_THRESHOLDS, VAT_DEREGISTRATION_ASSETS_RULES, VAT_CASH_ACCOUNTING_RULES, VAT_ERROR_CORRECTION_RULES, VAT_FLAT_RATE_RULES, CT_RATES, EMPLOYER_NI_RULES, AIA_LIMITS, SMALL_POOLS_LIMIT]);

/**
 * Is this figure one of the UK rules' own? Only as rules are written, in whole pounds with a £ and no
 * sign: an amount of yours has its pence. Anything else is taken to be yours, and is hidden.
 */
export function isStatutory(figure: string): boolean {
  const m = /^£(\d[\d,]*)$/.exec(figure.trim());
  return m !== null && amounts.has(Number(m[1]!.replace(/,/g, '')));
}
