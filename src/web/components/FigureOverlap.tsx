import type { FigureOverlapWarning } from '../../shared/api';
import { Callout } from './ui';

export function FigureOverlap({
  warning,
  className,
}: {
  warning?: FigureOverlapWarning;
  className?: string;
}) {
  if (!warning) return null;
  return (
    <Callout tone="warn" title="Check overlapping figures" className={className}>
      <p className="max-w-[65ch]">{warning.message}</p>
      <ul className="mt-2 space-y-2">
        {warning.groups.map((group, i) => (
          <li key={i}>
            <div className="font-medium text-ink">{group.label}</div>
            <ul className="list-disc pl-5 tabular-nums [overflow-wrap:anywhere]">
              {group.documents.map((doc, j) => (
                <li key={j}>
                  <span className="sensitive">{doc}</span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </Callout>
  );
}
