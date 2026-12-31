// The original beside what was read from it: a PDF's pages as the server draws them, an image, a
// spreadsheet's table or a text export. Pages and images zoom and turn; a row of the review can ask
// for its place on the page, which is then marked. A PDF the server cannot draw (or a server that
// draws none) is shown by the browser instead, as the file itself.

import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, ExternalLink, RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ImportView } from '../../shared/api';
import { api, pageImage, useApi, type ApiError, type DocumentPages, type PageLines } from '../lib/api';
import { cn, fileSize } from '../lib/format';
import { nextTurn, turnedBox, turnedShape, type Box, type Turn } from '../lib/rotate';
import { ButtonLink, IconButton, LoadState, Select } from './ui';

/** Where to look: a row's page, and the words to mark on it, best first. A new `at` looks again. */
export interface LookAt {
  page: number;
  find: string[];
  at: number;
}

/** How wide a page is drawn, as a share of the viewer. */
const ZOOMS = [1, 1.25, 1.5, 2, 3];
const isPdf = (mediaType: string) => mediaType === 'application/pdf';

/** The PDF's pages; null when they cannot be drawn, undefined while asked for. */
export function useDocumentPages(rec: Pick<ImportView, 'id' | 'document'>): DocumentPages | null | undefined {
  const q = useQuery<DocumentPages, ApiError>({
    queryKey: ['import-pages', rec.id],
    queryFn: ({ signal }) => api<DocumentPages>(`/imports/${rec.id}/pages`, { signal }),
    enabled: isPdf(rec.document.mediaType),
    retry: false,
    staleTime: Infinity,
  });
  if (!isPdf(rec.document.mediaType) || q.error) return null;
  return q.data && q.data.pageCount > 0 ? q.data : q.data ? null : undefined;
}

/** The marks for a row on its page: its amount where the page prints it, else its words. */
function useMarks(id: string, page: number, look: LookAt | null): Box[] {
  const q = useQuery<PageLines['lines'], ApiError>({
    queryKey: ['import-lines', id, look?.page, look?.find],
    queryFn: async ({ signal }) => {
      for (const words of look!.find) {
        const r = await api<PageLines>(`/imports/${id}/pages/${look!.page}/lines?q=${encodeURIComponent(words)}`, { signal });
        if (r.lines.length) return r.lines;
      }
      return [];
    },
    enabled: look !== null && look.find.length > 0,
    retry: false,
    staleTime: Infinity,
  });
  return look && look.page === page ? (q.data ?? []) : [];
}

/** A page or an image, zoomed and turned inside a box that scrolls. `shape` is its size before turning. */
function Sheet({ src, alt, shape, zoom, turn, marks = [], onShape }: { src: string; alt: string; shape: { width: number; height: number } | null; zoom: number; turn: Turn; marks?: Box[]; onShape?: (s: { width: number; height: number }) => void }) {
  const box = shape ? turnedShape(shape, turn) : null;
  const quarter = turn % 180 !== 0;
  const mark = useRef<HTMLDivElement>(null);
  const first = marks[0];
  // The marked row in the middle of the box, and again when zooming or turning moves it. Only the box scrolls, never the page.
  useEffect(() => {
    const at = mark.current?.getBoundingClientRect();
    const box = mark.current?.closest('[data-document-box]');
    if (!at || !box) return;
    const room = box.getBoundingClientRect();
    box.scrollBy({ top: at.top + at.height / 2 - room.top - room.height / 2, left: at.left + at.width / 2 - room.left - room.width / 2 });
  }, [first?.x, first?.y, src, zoom, turn]);
  return (
    <div className="relative mx-auto" style={{ width: `${zoom * 100}%`, ...(box ? { aspectRatio: `${box.width} / ${box.height}` } : {}) }}>
      <img
        src={src}
        alt={alt}
        onLoad={(e) => onShape?.({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
        className={cn('sensitive block', box ? 'absolute top-1/2 left-1/2 max-w-none' : 'w-full')}
        // Turned a quarter, the picture's width runs down the box: sized by the other side, then turned about its middle.
        style={box && shape ? { width: quarter ? `${(shape.width / box.width) * 100}%` : '100%', transform: `translate(-50%, -50%) rotate(${turn}deg)` } : undefined}
      />
      {marks.map((m, i) => {
        const b = turnedBox(m, turn);
        // A little room round the line, so the mark never sits on its letters.
        return <div key={i} ref={i === 0 ? mark : undefined} data-mark className="absolute rounded-[3px] bg-warn/25 ring-2 ring-warn" style={{ left: `calc(${b.x * 100}% - 3px)`, top: `calc(${b.y * 100}% - 3px)`, width: `calc(${b.w * 100}% + 6px)`, height: `calc(${b.h * 100}% + 6px)` }} />;
      })}
    </div>
  );
}

function SheetTable({ rec }: { rec: ImportView }) {
  const [sheetName, setSheetName] = useState('');
  const sheet = useApi<{ sheet: string; sheets: string[]; rows: string[][]; total: number }>(['import-table', rec.id, sheetName], `/imports/${rec.id}/table${sheetName ? `?sheet=${encodeURIComponent(sheetName)}` : ''}`);
  if (!sheet.data) return <div className="p-3"><LoadState query={sheet} what="this sheet" /></div>;
  const d = sheet.data;
  return (
    <div className="p-2">
      <div className="flex flex-wrap items-center gap-2 px-1 pb-2 text-xs text-ink-3">
        {d.sheets.length > 1 ? (
          <Select value={d.sheet} onChange={(e) => setSheetName(e.target.value)} className="h-8 w-auto text-[13px]" aria-label="Sheet">
            {d.sheets.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        ) : (
          <span>Sheet “{d.sheet}”</span>
        )}
        {d.sheets.length > 1 && <span>{d.sheets.length} sheets with a table</span>}
        {d.total > d.rows.length && (
          <span>
            the first {d.rows.length} of {d.total} rows
          </span>
        )}
      </div>
      <table className="sensitive border-collapse text-xs text-ink-2 tabular-nums">
        <tbody>
          {d.rows.map((row, i) => (
            <tr key={i} className={i === 0 ? 'font-semibold text-ink' : undefined}>
              {row.map((cell, j) => (
                <td key={j} className="border border-line px-1.5 py-0.5 whitespace-nowrap">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TextFile({ id }: { id: string }) {
  const text = useApi<string>(['import-file', id], `/imports/${id}/file`);
  if (typeof text.data !== 'string') return <div className="p-3"><LoadState query={text} what="this file" /></div>;
  return <pre className="sensitive p-3 font-mono text-xs leading-relaxed whitespace-pre text-ink-2">{text.data.split('\n').slice(0, 400).join('\n')}</pre>;
}

/** The file itself, in a tab of its own. */
export function OpenFile({ rec }: { rec: Pick<ImportView, 'id'> }) {
  return (
    <a href={`/api/imports/${rec.id}/file`} target="_blank" rel="noreferrer" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-3 hover:bg-panel-2 hover:text-ink" aria-label="Open the file in a new tab" title="Open the file in a new tab">
      <ExternalLink className="size-4" />
    </a>
  );
}

/** `look`: a row's place, asked for by choosing it in the review. `bar`: its name and size on top, for where nothing round it says them. */
export function DocumentViewer({ rec, look = null, bar = true, className }: { rec: ImportView; look?: LookAt | null; bar?: boolean; className?: string }) {
  const url = `/api/imports/${rec.id}/file`;
  const { mediaType } = rec.document;
  const image = mediaType.startsWith('image/');
  const sheet = /spreadsheet|ms-excel/.test(mediaType);
  const pages = useDocumentPages(rec);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(0);
  const [turn, setTurn] = useState<Turn>(0);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  // Drawn when asked for: one that fails to draw is said, with the way to the file itself.
  const [undrawn, setUndrawn] = useState<number | null>(null);
  const marks = useMarks(rec.id, page, pages ? look : null);
  useEffect(() => {
    if (look && pages) setPage(Math.min(pages.pageCount, Math.max(1, look.page)));
  }, [look, pages]);
  const drawn = image || Boolean(pages);
  const go = (p: number) => {
    setUndrawn(null);
    setPage(p);
  };
  return (
    <section aria-label="The document" className={cn('flex h-full flex-col overflow-hidden rounded-xl border border-line bg-panel', className)}>
      {bar && (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line py-1 pr-1 pl-3 text-[13px]">
        <span className="min-w-0 flex-1 truncate font-medium text-ink" title={rec.document.fileName}>
          {rec.document.fileName}
        </span>
        <span className="text-xs text-ink-3 tabular-nums">{fileSize(rec.document.size)}</span>
        <OpenFile rec={rec} />
      </div>
      )}
      {drawn && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-line px-2 py-1">
          {pages && pages.pageCount > 1 ? (
            <div className="flex items-center gap-1 text-[13px] text-ink-2">
              <IconButton label="Previous page" className="size-8" disabled={page <= 1} onClick={() => go(page - 1)}>
                <ChevronLeft className="size-4" />
              </IconButton>
              <Select value={page} onChange={(e) => go(Number(e.target.value))} aria-label="Page" className="h-8 w-20 text-[13px]">
                {pages.pages.map((_, i) => (
                  <option key={i} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
              </Select>
              <span className="whitespace-nowrap tabular-nums">of {pages.pageCount}</span>
              <IconButton label="Next page" className="size-8" disabled={page >= pages.pageCount} onClick={() => go(page + 1)}>
                <ChevronRight className="size-4" />
              </IconButton>
            </div>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-0.5">
            <IconButton label="Zoom out" className="size-8" disabled={zoom === 0} onClick={() => setZoom((z) => Math.max(0, z - 1))}>
              <ZoomOut className="size-4" />
            </IconButton>
            <span className="w-11 text-center text-xs text-ink-3 tabular-nums" aria-live="polite">
              {ZOOMS[zoom]! * 100}%
            </span>
            <IconButton label="Zoom in" className="size-8" disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))}>
              <ZoomIn className="size-4" />
            </IconButton>
            <IconButton label="Turn a quarter clockwise" className="size-8" onClick={() => setTurn(nextTurn)}>
              <RotateCw className="size-4" />
            </IconButton>
          </div>
        </div>
      )}
      <div data-document-box className="min-h-0 flex-1 overflow-auto bg-panel-2" tabIndex={0} role="group" aria-label="The document’s contents">
        {image ? (
          <Sheet src={url} alt={rec.document.fileName} shape={natural} zoom={ZOOMS[zoom]!} turn={turn} onShape={setNatural} />
        ) : pages ? (
          undrawn === page ? (
            <div className="flex flex-col items-start gap-2 p-4 text-[13px] text-ink-2">
              Page {page} could not be drawn.
              <ButtonLink href={`${url}#page=${page}`} target="_blank" rel="noreferrer" size="sm">Open the file</ButtonLink>
            </div>
          ) : (
            // Its own element for each page: the last one's picture never shows under this one's marks.
            <div key={page} onErrorCapture={() => setUndrawn(page)}>
              <Sheet src={pageImage(rec.id, page)} alt={`Page ${page} of ${rec.document.fileName}`} shape={pages.pages[page - 1] ?? null} zoom={ZOOMS[zoom]!} turn={turn} marks={marks} />
            </div>
          )
        ) : isPdf(mediaType) ? (
          pages === null && <iframe src={`${url}#view=FitH`} title={rec.document.fileName} className="sensitive h-full min-h-[70dvh] w-full" />
        ) : sheet ? (
          <SheetTable rec={rec} />
        ) : (
          <TextFile id={rec.id} />
        )}
      </div>
    </section>
  );
}
