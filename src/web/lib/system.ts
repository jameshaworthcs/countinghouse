// GET /system for the pages that show it, with this machine's own names taken out on demo data.

import type { SystemResponse } from '../../shared/api';
import { useApi } from './api';
import { useAppData } from './data';
import { maskedSystem } from './demo-mask';

/** GET /system, as this page may show it. */
export function useSystem() {
  const { data } = useAppData();
  const q = useApi<SystemResponse>(['system'], '/system');
  return data.demo && q.data ? { ...q, data: maskedSystem(q.data) } : q;
}
