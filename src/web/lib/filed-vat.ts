// Saving a change that may move VAT returns already filed: a company's VAT scheme, and its registration.
// The server refuses one that would until each return is confirmed (422 `filed-vat-periods`, naming them).
// What is confirmed is the change it was asked of and no other. So a question belongs to one revision of the
// form: any edit begins another, which has none, even when the answer comes only after the edit.

import { useState } from 'react';
import type { FiledVatChange } from '../../shared/api';
import { useApiMutation, type ApiError } from './api';

export interface Sent {
  /** The revision of the form that was sent. */
  revision: number;
  /** The returns confirmed, by their last day. */
  confirm?: string[];
}

/** What the server said of the form as it is now: nothing, when what it answered was an earlier revision. */
export function refusalOf(save: { error: ApiError | null; variables: Sent | undefined }, revision: number): { error: ApiError | null; filed: FiledVatChange[] } {
  if (!save.error || save.variables?.revision !== revision) return { error: null, filed: [] };
  return { error: save.error, filed: save.error.code === 'filed-vat-periods' ? ((save.error.data as { filedPeriods?: FiledVatChange[] } | undefined)?.filedPeriods ?? []) : [] };
}

export interface FiledVatSave {
  /** On its way: nothing on the form may be changed until it is answered. */
  saving: boolean;
  error: ApiError | null;
  /** The returns filed that this very change would move, waiting to be confirmed. */
  filed: FiledVatChange[];
  save: () => void;
  /** Save what was asked about, saying yes to each return it named. */
  confirm: () => void;
  /** Call with every edit: it takes back whatever was refused or asked. */
  edited: () => void;
}

export function useFiledVatSave<T>(send: (confirm: string[] | undefined) => Promise<T>, onSaved: (r: T) => void): FiledVatSave {
  const [revision, setRevision] = useState(0);
  const m = useApiMutation((s: Sent) => send(s.confirm), { onSuccess: (r) => onSaved(r) });
  const { error, filed } = refusalOf(m, revision);
  return {
    saving: m.isPending,
    error,
    filed,
    save: () => m.mutate({ revision }),
    confirm: () => filed.length > 0 && m.mutate({ revision, confirm: filed.map((p) => p.periodEnd) }),
    edited: () => setRevision((n) => n + 1),
  };
}
