import { Icon } from "@/components/ds";
import type { AccountStatement } from "@/server/documents";
import { formatDate } from "@/server/lib/period";

/** An account's stored statements, newest period first, each opening the PDF. */
export function StatementList({ statements }: { statements: AccountStatement[] }) {
  if (!statements.length) return null;
  return (
    <details className="group">
      <summary className="flex cursor-pointer select-none items-center gap-1 text-xs text-fg-3 hover:text-fg">
        <Icon name="chevron-right" size={14} className="transition-transform group-open:rotate-90" />
        Statements ({statements.length} stored)
      </summary>
      <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto text-sm">
        {statements.map((s) => (
          <li key={s.documentId}>
            <a
              href={`/api/documents/${s.documentId}`}
              target="_blank"
              rel="noopener"
              className="flex items-center gap-2 py-1.5 hover:text-accent-text"
            >
              <Icon name="file-text" size={14} className="shrink-0 text-fg-3" />
              <span className="tabular-nums">
                {s.periodStart && s.periodEnd
                  ? `${formatDate(s.periodStart)} – ${formatDate(s.periodEnd)}`
                  : s.periodEnd
                    ? formatDate(s.periodEnd)
                    : s.title}
              </span>
              <Icon name="external-link" size={12} className="ml-auto shrink-0 text-fg-3" />
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
