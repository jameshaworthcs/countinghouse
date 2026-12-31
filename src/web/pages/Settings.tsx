import { Link, useLocation, useNavigate } from 'react-router';
import { AuditLog } from '../components/Audit';
import { EarmarksSettings } from '../components/Earmarks';
import { LiveFeedsSettings } from '../components/LiveFeed';
import { NumberFields, PageHeader, Tabs } from '../components/ui';
import { usePublicDemo } from '../lib/data';
import { cn } from '../lib/format';
import { inPublicDemo } from '../lib/nav';
import { AgentAccess } from './settings/AgentAccess';
import { CategoriesEditor } from './settings/CategoriesEditor';
import { DataAndGit } from './settings/DataAndGit';
import { ExtractionForm } from './settings/ExtractionForm';
import { Health } from './settings/Health';
import { ProfileForm } from './settings/ProfileForm';
import { RulesEditor } from './settings/RulesEditor';
import { TaxDocuments } from './settings/TaxDocuments';

export { Health };
export { FlexiblyAccessedField } from './settings/ProfileForm';
export { ReapplyPayee, ReapplyPreview, type ReapplyBody } from './settings/ReapplyPreview';

const allGroups = [
  {
    label: 'Personal',
    tabs: [
      { value: 'profile', label: 'Profile' },
      { value: 'tax-documents', label: 'Tax documents' },
      { value: 'earmarks', label: 'Set aside' },
    ],
  },
  {
    label: 'Payments',
    tabs: [
      { value: 'categories', label: 'Categories' },
      { value: 'rules', label: 'Rules' },
    ],
  },
  {
    label: 'Services',
    tabs: [
      { value: 'extraction', label: 'Models & import' },
      { value: 'feeds', label: <>Feeds<span className="sr-only sm:not-sr-only"> &amp; market data</span></> },
      { value: 'access', label: 'Agent access' },
    ],
  },
  {
    label: 'Data',
    tabs: [
      { value: 'data', label: 'Data & git' },
      { value: 'health', label: 'Data health' },
      { value: 'audit', label: 'Audit log' },
    ],
  },
];

export default function Settings() {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const publicDemo = usePublicDemo();
  // The hosted demo leaves out the server's own settings, and a group with nothing else in it.
  const groups = publicDemo ? allGroups.map((g) => ({ ...g, tabs: g.tabs.filter((t) => inPublicDemo(`/settings#${t.value}`)) })).filter((g) => g.tabs.length > 0) : allGroups;
  const requested = hash.slice(1);
  const match = groups.find((g) => g.tabs.some((t) => t.value === requested));
  const group = match ?? groups[0]!;
  const section = match ? requested : 'profile';
  return (
    <div>
      <PageHeader title="Settings" />
      <nav aria-label="Settings groups" className="mb-2 flex flex-wrap gap-1">
        {groups.map((g) => (
          <Link
            key={g.label}
            to={`#${g === group ? section : g.tabs[0]!.value}`}
            aria-current={g === group ? 'true' : undefined}
            className={cn('rounded-lg px-2 py-2 text-[13px] font-medium sm:px-3 sm:text-sm', g === group ? 'bg-accent-soft text-accent' : 'text-ink-2 hover:bg-panel-2')}
          >
            {g.label}
          </Link>
        ))}
      </nav>
      <Tabs value={section} onChange={(v) => navigate({ hash: v })} tabs={group.tabs} />
      {section === 'profile' && <NumberFields><ProfileForm /></NumberFields>}
      {section === 'extraction' && <ExtractionForm />}
      {section === 'categories' && <CategoriesEditor />}
      {section === 'rules' && <RulesEditor />}
      {section === 'tax-documents' && <TaxDocuments />}
      {section === 'data' && <DataAndGit />}
      {section === 'feeds' && <LiveFeedsSettings />}
      {section === 'earmarks' && <EarmarksSettings />}
      {section === 'access' && <AgentAccess />}
      {section === 'audit' && <AuditLog />}
      {section === 'health' && <Health />}
    </div>
  );
}
