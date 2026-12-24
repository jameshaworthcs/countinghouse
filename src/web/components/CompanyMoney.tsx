// A company's amounts as its routes give them: pence for what its books work out, whole pounds for what
// it files. Always the company's own, so privacy mode hides them.

import { fromMinor } from '../../shared/money';
import { Money } from './ui';

/** Pence as money. */
export const Pence = ({ value, className }: { value: number | null; className?: string }) => <Money value={value === null ? null : fromMinor(value)} {...(className ? { className } : {})} />;
/** Whole pounds as money, no pence. */
export const Pounds = ({ value, className }: { value: number; className?: string }) => <Money value={value} decimals={0} {...(className ? { className } : {})} />;
