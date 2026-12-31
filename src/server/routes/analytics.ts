import { Hono } from 'hono';
import { addDays, addMonths, formatDate, startOfMonth, today } from '../../shared/dates';
import { subMoney } from '../../shared/money';
import { treatyRateText } from '../../shared/saforms';
import { taxYear } from '../../shared/uk';
import { csvCell, type AppContext } from '../context';
import { StoreError } from '../store';
import { reportMonth, reportRange, reportYear } from './report-period';

export function analyticsRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const a = ctx.analytics;
  /** Anyone can ask the hosted demo for any dates, so there they stay inside its data. */
  const range = (from?: string, to?: string) => reportRange(from, to, ctx.publicDemo ? a.span : undefined);

  // Today's figures count a live feed's reading that stands for today (FORMULAS.md §9, "Live readings").
  app.get('/summary', (c) => c.json(a.summary(ctx.imports.counts(), ctx.feeds.liveOverrides())));

  app.get('/estate', (c) => {
    const grouping = c.req.query('grouping') === 'access' ? 'access' : 'wrapper';
    const { from, to } = range(c.req.query('from'), c.req.query('to') ?? today());
    return c.json(a.estateSeries(from, to, grouping));
  });

  /** Why the total changed: over one of the Overview's periods (`period`), or from the close of `since` to that of `to`. */
  app.get('/estate/change', (c) => {
    const asked = c.req.query('since');
    const live = ctx.feeds.liveOverrides();
    if (asked === undefined) return c.json(a.worthChange(c.req.query('period') ?? '30d', live));
    const { from: since = asked, to = today() } = range(asked, c.req.query('to') ?? today());
    if (to > today()) throw new StoreError('Choose today or an earlier day.', 400);
    return c.json(a.worthChange({ since, to }, live));
  });

  app.get('/cashflow', (c) => {
    const { from, to = today() } = range(c.req.query('from'), c.req.query('to') ?? today());
    return c.json(a.cashflow(from ?? addDays(to, -364), to));
  });

  app.get('/spending', (c) => {
    const { from, to = today() } = range(c.req.query('from'), c.req.query('to') ?? today());
    return c.json(a.spending(from ?? startOfMonth(addMonths(to, -2)), to));
  });

  app.get('/recurring', (c) => c.json(a.recurring()));
  app.get('/budgets', (c) => {
    const month = c.req.query('month');
    return c.json(a.budgets(month === undefined ? undefined : reportMonth(month)));
  });
  app.get('/goals/progress', (c) => c.json(a.goals()));
  app.get('/pay', (c) => c.json(a.pay(reportYear(c.req.query('taxYear')))));

  app.get('/projections', (c) => {
    const months = Number(c.req.query('months') ?? 60);
    const adjust = Number(c.req.query('adjust') ?? 0);
    const { from: pastFrom, to: pastTo } = range(
      c.req.query('pastFrom') ?? c.req.query('from'),
      c.req.query('pastTo') ?? c.req.query('to'),
    );
    return c.json(
      a.projections({
        months: Number.isFinite(months) ? months : 60,
        spendingAdjustment: Number.isFinite(adjust) ? Math.max(-0.9, Math.min(2, adjust)) : 0,
        units: c.req.query('units') === 'nominal' ? 'nominal' : 'real',
        ...(pastFrom ? { pastFrom } : {}),
        ...(pastTo ? { pastTo } : {}),
      }),
    );
  });

  app.get('/coverage', (c) => c.json(a.coverage()));

  app.get('/allowances', (c) => c.json(a.allowances(reportYear(c.req.query('taxYear')))));

  app.get('/self-assessment', (c) => {
    const sa = a.selfAssessment(reportYear(c.req.query('taxYear')));
    if (c.req.query('format') !== 'csv') return c.json(sa);
    const esc = csvCell;
    const r = sa.taxReturn;
    const lines: string[] = [];
    if (r) {
      // The return box by box: the page it is printed on, what to enter online, on paper, and where it came from.
      lines.push('form,page,for,box,wording,enter online,on paper,state,basis');
      for (const p of r.pages) for (const b of p.boxes) if (b.state !== 'blank' || b.always) lines.push([p.form, b.page ?? p.page, p.instance ?? '', b.box, b.label, b.entered, b.paper ?? b.entered, b.state, b.basis].map(esc).join(','));
      if (r.foreignTax) {
        lines.push('', 'country,treaty rate,foreign tax taken off,most the treaty allows,in column C,not in column C: reclaim what is over the treaty rate from that country');
        for (const t of r.foreignTax) lines.push([t.country, treatyRateText(t), t.takenOff.toFixed(2), t.allowed.toFixed(2), t.claimed.toFixed(2), t.over?.toFixed(2) ?? 'not known'].map(esc).join(','));
      }
      const c = r.calculation;
      lines.push('', 'step,amount,rate,tax');
      lines.push(['Total income', c.totalIncome, '', ''].map(String).map(esc).join(','));
      lines.push(['Personal allowance', -c.personalAllowance, '', ''].map(String).map(esc).join(','));
      const step = (l: { label: string; amount?: number; rate?: number; tax?: number }) => lines.push([l.label, l.amount ?? '', l.rate ?? '', l.tax ?? ''].map(String).map(esc).join(','));
      // Every step the total and the balance are made of, so the tax column adds up to each.
      for (const l of [...c.lines, ...c.reducers]) step(l);
      if (c.hicbc) step({ label: 'High Income Child Benefit Charge', tax: c.hicbc });
      for (const l of [...c.class4Lines, ...(c.capitalGains?.lines ?? []), ...(c.studentLoan?.lines ?? [])]) step(l);
      if (c.studentLoan?.deducted) step({ label: 'Less student loan taken off your pay', tax: subMoney(c.studentLoan.payable, c.studentLoan.due) });
      lines.push(['Total tax for the year', '', '', c.totalLiability].map(String).map(esc).join(','));
      for (const l of c.settling) step(l);
      lines.push(['Left to pay for the year', '', '', c.balancing].map(String).map(esc).join(','));
      // What to pay HMRC and when, each way the page gives: the year's balance alone leaves out the payments on account.
      const o = r.owed;
      const { dueJanuary, dueJuly, poa } = o.withoutCoding;
      if (o.withCoding || dueJanuary > 0 || dueJuly > 0) {
        const next = taxYear(Number(r.taxYear.label.slice(0, 4)) + 1).label;
        const pay = (how: string, payment: string, due: string, amount: number) => lines.push([how, payment, due, amount].map(esc).join(','));
        const [total, second] = [`Total to pay by ${formatDate(o.januaryDue)}`, `Second payment on account for ${next}`];
        lines.push('', 'how,payment,due,amount');
        if (o.withCoding) {
          const coded = `Through your tax code (return sent online by ${formatDate(o.withCoding.by)})`;
          pay(coded, `Collected through your pay from April ${o.januaryDue.slice(0, 4)}`, '', o.withCoding.coded);
          pay(coded, total, o.januaryDue, o.withCoding.dueJanuary);
          pay(coded, second, o.julyDue, o.withCoding.dueJuly);
        }
        const direct = 'Paid to HMRC directly';
        pay(direct, `${o.balance < 0 ? 'Overpaid' : 'Left to pay'} for ${r.taxYear.label}`, o.januaryDue, o.balance);
        pay(direct, `First payment on account for ${next}`, o.januaryDue, poa.first);
        pay(direct, total, o.januaryDue, dueJanuary);
        pay(direct, second, o.julyDue, dueJuly);
      }
      if (r.owed.leftOut) lines.push('', esc(r.owed.leftOut));
      if (!r.readiness.ready) lines.push('', esc(`Not ready: ${r.readiness.blockers.map((b) => b.text).join('; ')}`));
    } else {
      lines.push('section,item,where,amount,status,basis,notes');
      for (const s of sa.sections) for (const i of s.items) lines.push([s.title, i.label, i.where, i.amount?.toFixed(2) ?? '', i.status, i.basis, i.notes.join(' ')].map(esc).join(','));
    }
    lines.push('', esc(sa.disclaimer));
    return new Response(lines.join('\n') + '\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="self-assessment-${sa.taxYear.label.replace('/', '-')}.csv"` },
    });
  });

  app.get('/investments', (c) => c.json(a.investments(ctx.feeds.liveOverrides())));
  app.get('/monthly', (c) => c.json(a.monthly()));
  /** A month's figures (docs/FORMULAS.md §18): YYYY-MM, not after this month. */
  app.get('/month/:month', (c) => {
    const month = reportMonth(c.req.param('month'));
    if (month > today().slice(0, 7)) throw new StoreError('Choose this month or an earlier one.', 400);
    return c.json(a.month(month));
  });
  app.get('/capture', (c) => c.json(a.capture()));
  app.get('/data-health', async (c) => {
    // A data repository with a remote is a health problem of its own: one push publishes it.
    const g = await ctx.git.status();
    return c.json({ ...a.health(), ...(g.remoteWarning ? { remotes: { warning: g.remoteWarning, public: Boolean(g.remotes?.some((r) => r.public)) } } : {}) });
  });

  return app;
}
