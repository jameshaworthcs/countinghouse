// GET /system for the pages that show it, and this machine's own names taken out of errors on demo data.

import type { SystemResponse } from '../../shared/api';
import { useApi } from './api';
import { useAppData } from './data';
import { withoutMachine } from '../../shared/demo-mask';

/** GET /system. On demo data the server takes the machine's folders and hosts out of it (src/server/system-view.ts). */
export const useSystem = () => useApi<SystemResponse>(['system'], '/system');

/** For an error, a log line or a transcript, which can name the machine it ran on: on demo data, without its folders and hosts. */
export function useDemoText(): <T extends string | undefined>(text: T) => T {
  const { data } = useAppData();
  return (text) => (data.demo && text ? (withoutMachine(text) as typeof text) : text);
}
