// Proposed fixes as every page asks for them: how many wait (the menu's count, the command palette),
// and who proposed one. Apart from components/Proposals.tsx, which draws them, so that asking does not
// bring the drawing with it.

import type { ProposalListResponse } from '../../shared/api';
import type { ProposalStatus, Provenance } from '../../shared/schema';
import { useApi } from './api';
import { usePublicDemo } from './data';

/** Those waiting for you, and those decided. None on the hosted demo, where nobody can decide one. */
export function useProposals() {
  return useApi<ProposalListResponse>(['proposals'], usePublicDemo() ? null : '/proposals', { refetchInterval: 30_000 });
}

/** "Claude Code on my-server (claude-opus-5-5)", or the in-app job that proposed it. */
export function proposedBy(p: Provenance): string {
  const who = p.jobId ? `an agent job${p.promptVersion ? ` (${p.promptVersion})` : ''}` : (p.session ?? 'an agent');
  return p.model ? `${who}, ${p.model}` : who;
}

/** A proposal you just decided, carried to where you land next (the next one waiting, or the queue). */
export interface DecidedHandoff {
  id: string;
  title: string;
  status: Exclude<ProposalStatus, 'pending'>;
  /** Changes applied. */
  applied?: number;
  /** Other proposals it left with nothing to do, closed as already done. */
  alsoDone?: { id: string; title: string }[];
}

/** Router state for landing after a decision. */
export interface DecidedState {
  decided: DecidedHandoff;
}
