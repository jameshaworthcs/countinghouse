import { lazy, Suspense, type ReactNode } from 'react';
import { createBrowserRouter, Link, Navigate, RouterProvider, useLocation } from 'react-router';
import { Layout } from './components/Layout';
import { RouteError } from './components/RouteError';
import { Loading, LoadState } from './components/ui';
import { useApi } from './lib/api';
import { DataProvider } from './lib/data';
import { Login } from './pages/Login';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const Accounts = lazy(() => import('./pages/Accounts'));
const AccountDetail = lazy(() => import('./pages/AccountDetail'));
const Transactions = lazy(() => import('./pages/Transactions'));
const Spending = lazy(() => import('./pages/Spending'));
const Categorise = lazy(() => import('./pages/Categorise'));
const Projections = lazy(() => import('./pages/Projections'));
const Planning = lazy(() => import('./pages/Planning'));
const Investments = lazy(() => import('./pages/Investments'));
const TaxYear = lazy(() => import('./pages/TaxYear'));
const Import = lazy(() => import('./pages/Import'));
const Review = lazy(() => import('./pages/Review'));
const Proposal = lazy(() => import('./pages/Proposal'));
const Settings = lazy(() => import('./pages/Settings'));
const Assumptions = lazy(() => import('./pages/Assumptions'));
const Sessions = lazy(() => import('./pages/Sessions'));
const Reviews = lazy(() => import('./pages/Reviews'));
const Ask = lazy(() => import('./pages/Ask'));
const Earmarks = lazy(() => import('./pages/Earmarks'));
const Company = lazy(() => import('./pages/Company'));

interface AuthStatus {
  configured: boolean;
  method: 'oidc' | 'password' | null;
  user: string | null;
  localAccess: boolean;
  /** The hosted demo, which has no sign-in. */
  publicDemo?: boolean;
}

/** Signed in (or local access without a password configured) before anything else loads. */
function RequireAuth({ children }: { children: ReactNode }) {
  const status = useApi<AuthStatus>(['auth-status'], '/auth/status');
  const location = useLocation();
  if (!status.data) return <div className="p-8"><LoadState query={status} what="Counting House" /></div>;
  const { configured, user, localAccess, publicDemo } = status.data;
  if (configured && !user) {
    // A cached "signed out" can predate the session, so wait for a refetch before redirecting.
    if (status.isFetching) return <div className="p-8"><Loading /></div>;
    return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  }
  if (!configured && !localAccess && !publicDemo) {
    return (
      <div className="mx-auto mt-24 max-w-md rounded-xl border border-line bg-panel p-6 text-sm text-ink-2">
        <h1 className="mb-2 text-lg font-semibold text-ink">Login not configured</h1>
        This server has no username or password yet, so it only accepts local connections. On the server, run <code className="rounded bg-panel-2 px-1">npm run set-password</code> and restart it.
      </div>
    );
  }
  return (
    <DataProvider fallback={<div className="p-8"><Loading /></div>}>
      {children}
    </DataProvider>
  );
}

function NotFound() {
  return (
    <div className="py-20 text-center text-sm text-ink-3">
      <h1 className="mb-1.5 text-lg font-semibold text-ink">Page not found</h1>
      <Link to="/" className="text-accent hover:underline">
        Go to Overview
      </Link>
    </div>
  );
}

const page = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

const router = createBrowserRouter([
  { path: '/login', element: <Login />, errorElement: <RouteError /> },
  {
    path: '/',
    element: (
      <RequireAuth>
        <Layout />
      </RequireAuth>
    ),
    // A failure in the shell replaces the whole screen; one in a page shows inside the shell.
    errorElement: <RouteError />,
    children: [
      {
        errorElement: <RouteError />,
        children: [
          { index: true, element: page(<Dashboard />) },
          { path: 'accounts', element: page(<Accounts />) },
          { path: 'accounts/:id', element: page(<AccountDetail />) },
          { path: 'earmarks', element: page(<Earmarks />) },
          { path: 'company/:id', element: page(<Company />) },
          { path: 'company/:id/:tab', element: page(<Company />) },
          { path: 'transactions', element: page(<Transactions />) },
          { path: 'spending', element: page(<Spending />) },
          { path: 'spending/categorise', element: page(<Categorise />) },
          { path: 'projections', element: page(<Projections />) },
          { path: 'planning', element: page(<Planning />) },
          { path: 'investments', element: page(<Investments />) },
          { path: 'tax', element: page(<TaxYear />) },
          { path: 'tax/:tab', element: page(<TaxYear />) },
          { path: 'assumptions', element: page(<Assumptions />) },
          { path: 'import', element: page(<Import />) },
          { path: 'import/:id', element: page(<Review />) },
          { path: 'proposals/:id', element: page(<Proposal />) },
          { path: 'reviews', element: page(<Reviews />) },
          { path: 'settings', element: page(<Settings />) },
          { path: 'sessions', element: page(<Sessions />) },
          { path: 'sessions/:id', element: page(<Sessions />) },
          { path: 'ask', element: page(<Ask />) },
          { path: 'ask/:id', element: page(<Ask />) },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
