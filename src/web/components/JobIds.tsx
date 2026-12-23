// What names a job on its documents: its PAYE reference and your payroll number. They identify you and
// your employer to HMRC, so privacy mode hides them wherever a job is described.

import { Fragment, type ReactNode } from 'react';

export function PayeReference({ value, label = 'PAYE' }: { value: string; label?: string }) {
  return (
    <>
      {label} <span className="sensitive">{value}</span>
    </>
  );
}

export function PayrollNumber({ value }: { value: string | readonly string[] }) {
  return (
    <>
      payroll no. <span className="sensitive">{typeof value === 'string' ? value : value.join(', ')}</span>
    </>
  );
}

/** Facts in one line with a dot between them, leaving out any there is nothing to say of. */
export function Dotted({ facts }: { facts: readonly ReactNode[] }) {
  return facts.filter(Boolean).map((f, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      {f}
    </Fragment>
  ));
}

/** A job's line under its employer's name. */
export function JobLine({ job }: { job: { employer: string; payeReference?: string | null | undefined; payrollNumbers?: readonly string[] | undefined; dates?: readonly ReactNode[]; names?: readonly string[] } }) {
  const also = (job.names ?? []).filter((n) => n !== job.employer);
  return <Dotted facts={[job.payeReference && <PayeReference value={job.payeReference} />, job.payrollNumbers?.length ? <PayrollNumber value={job.payrollNumbers} /> : null, ...(job.dates ?? []), also.length ? `also called ${also.join(', ')}` : null]} />;
}
