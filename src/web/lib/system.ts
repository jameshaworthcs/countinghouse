// GET /system for the pages that show it, with this machine's own names taken out on demo data.

import type { SystemResponse } from '../../shared/api';
import { useApi } from './api';
import { useAppData } from './data';
import { maskedSystem, withoutMachine } from './demo-mask';

/** GET /system, as this page may show it. */
export function useSystem() {
  const { data } = useAppData();
  const q = useApi<SystemResponse>(['system'], '/system');
  return data.demo && q.data ? { ...q, data: maskedSystem(q.data) } : q;
}

/** For an error, a log line or a transcript, which can name the machine it ran on: on demo data, without its folders and hosts. */
export function useDemoText(): <T extends string | undefined>(text: T) => T {
  const { data } = useAppData();
  return (text) => (data.demo && text ? (withoutMachine(text) as typeof text) : text);
}
