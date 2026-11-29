"use client";

import { memo, useCallback, useMemo, useState, useTransition } from "react";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  FilterBar,
  Icon,
  IconButton,
  Input,
  Notice,
  Select,
  cx,
  type SelectOption,
} from "@/components/ds";
import { useStable } from "@/components/ui/useStable";
import { deleteDocuments, updateDocuments, type DocumentPatch } from "@/server/actions/documents";
import type { DocumentAccountRef, DocumentListItem } from "@/server/documents";
import { formatDate } from "@/server/lib/period";
import type { DocumentKind } from "@/server/lib/documents/sniff";
import { DocumentSheet } from "./DocumentSheet";
import { KIND_META, KIND_OPTIONS, formatBytes } from "./kinds";
import { Uploader, type UploadSummary } from "./Uploader";
import { Backfill } from "./Backfill";

export function DocumentsView({
  items: itemsProp,
  accounts,
  uploadsDisabled,
}: {
  items: DocumentListItem[];
  accounts: DocumentAccountRef[];
  uploadsDisabled?: string | null;
}) {
  const items = useStable(itemsProp);
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<string[]>([]);
  const [accountFilter, setAccountFilter] = useState("");
  const [yearFilter, setYearFilter] = useState("");
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  // Ids from the last upload: shown on their own, editable inline, until "Done".
  const [recent, setRecent] = useState<number[] | null>(null);
  const [summary, setSummary] = useState<UploadSummary>({ failures: [], already: [] });
  const [openId, setOpenId] = useState<number | null>(null);
  const [showUpload, setShowUpload] = useState(items.length === 0);
  const [showBackfill, setShowBackfill] = useState(false);

  const accountOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: "No account" }, ...accounts.map((a) => ({ value: String(a.id), label: a.name }))],
    [accounts],
  );

  const years = useMemo(() => [...new Set(items.map((d) => d.year))].sort((a, b) => b - a), [items]);
  const kindCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of items) m.set(d.kind, (m.get(d.kind) ?? 0) + 1);
    return m;
  }, [items]);

  const reviewing = recent !== null;
  const visible = useMemo(() => {
    if (recent) {
      const ids = new Set(recent);
      return items.filter((d) => ids.has(d.id));
    }
    const q = query.trim().toLowerCase();
    const acct = accountFilter ? Number(accountFilter) : null;
    const year = yearFilter ? Number(yearFilter) : null;
    return items.filter(
      (d) =>
        (!kinds.length || kinds.includes(d.kind)) &&
        (acct == null || d.accountId === acct || d.statementAccounts.some((a) => a.id === acct)) &&
        (year == null || d.year === year) &&
        (!q ||
          [d.title, d.originalFilename, d.institution ?? "", d.notes ?? "", ...d.statementAccounts.map((a) => a.name)]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
  }, [items, recent, query, kinds, accountFilter, yearFilter]);

  const accountName = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);

  const toggle = useCallback((id: number) => {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }, []);
  const open = useCallback((id: number) => setOpenId(id), []);

  const visibleIds = visible.map((d) => d.id);
  const selectedVisible = visibleIds.filter((id) => selected.has(id));
  const allSelected = visibleIds.length > 0 && selectedVisible.length === visibleIds.length;

  function onUploaded(ids: number[], result: UploadSummary) {
    setRecent(ids);
    setSummary(result);
    setSelected(new Set(ids));
    setShowUpload(false);
  }

  function finishReview() {
    setRecent(null);
    setSummary({ failures: [], already: [] });
    setSelected(new Set());
  }

  const openDoc = openId != null ? items.find((d) => d.id === openId) : undefined;

  return (
    <div className="space-y-4">
      {uploadsDisabled ? (
        <Notice tone="info">{uploadsDisabled}</Notice>
      ) : showUpload ? (
        <Card
          title="Add documents"
          meta={
            items.length === 0 && !showBackfill ? (
              <button type="button" className="text-accent-text hover:underline" onClick={() => setShowBackfill(true)}>
                Already imported statements? Attach them instead
              </button>
            ) : undefined
          }
          action={
            items.length > 0 ? <IconButton icon="x" label="Close" size="sm" onClick={() => setShowUpload(false)} /> : null
          }
        >
          <Uploader onUploaded={onUploaded} />
        </Card>
      ) : (
        !reviewing &&
        !showBackfill && (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" icon="file-spreadsheet" onClick={() => setShowBackfill(true)}>
              Attach past statements
            </Button>
            <Button icon="upload" onClick={() => setShowUpload(true)}>
              Upload
            </Button>
          </div>
        )
      )}

      {showBackfill && !uploadsDisabled && <Backfill onClose={() => setShowBackfill(false)} />}

      {reviewing ? (
        <Notice
          tone="ok"
          title={`${recent!.length} file${recent!.length === 1 ? "" : "s"} uploaded`}
          action={<Button size="sm" onClick={finishReview}>Done</Button>}
        >
          Check the type, account and year we guessed for each one. Select several to set them at once.
          {summary.already.length > 0 && (
            <p className="mt-2 text-fg-2">
              Already stored, so kept once: {summary.already.join(", ")}
            </p>
          )}
          {summary.failures.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-danger">
              {summary.failures.map((f, i) => (
                <li key={i}>
                  <span className="font-medium">{f.name}</span> wasn&apos;t stored: {f.error}
                </li>
              ))}
            </ul>
          )}
        </Notice>
      ) : (
        items.length > 0 && (
          <FilterBar
            search={query}
            onSearch={setQuery}
            placeholder="Search titles, files, institutions"
            chips={KIND_OPTIONS.filter((k) => kindCounts.has(k.value)).map((k) => ({
              id: k.value,
              label: KIND_META[k.value].plural,
              count: kindCounts.get(k.value),
            }))}
            active={kinds}
            onToggle={(id) => setKinds((ks) => (ks.includes(id) ? ks.filter((k) => k !== id) : [...ks, id]))}
          >
            <Select
              aria-label="Account"
              value={accountFilter}
              onChange={(e) => setAccountFilter(e.target.value)}
              options={[{ value: "", label: "All accounts" }, ...accounts.map((a) => ({ value: String(a.id), label: a.name }))]}
              className="w-auto"
            />
            <Select
              aria-label="Year"
              value={yearFilter}
              onChange={(e) => setYearFilter(e.target.value)}
              options={[{ value: "", label: "All years" }, ...years.map((y) => String(y))]}
              className="w-auto"
            />
          </FilterBar>
        )
      )}

      {items.length === 0 && !reviewing ? (
        <Card>
          <EmptyState
            icon="folder-open"
            title="No documents yet"
            body="Statements you import on the Import page are kept here automatically. Upload anything else you want on hand: 1099s, W-2s, loan papers, insurance policies."
          />
        </Card>
      ) : (
        <Card padded={false}>
          {/* Bulk actions live in this header row, so selecting never shifts the list. */}
          <div className="sticky top-0 z-10 flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 rounded-t-card border-b border-line bg-surface px-4 py-2 text-sm text-fg-2">
            <Checkbox
              aria-label="Select all"
              checked={allSelected}
              onChange={() => setSelected(allSelected ? new Set() : new Set(visibleIds))}
            />
            {selectedVisible.length > 0 ? (
              <BulkBar
                ids={selectedVisible}
                accountOptions={accountOptions}
                onDeleted={() => {
                  setSelected(new Set());
                  if (recent) setRecent(recent.filter((id) => !selectedVisible.includes(id)));
                }}
              />
            ) : (
              <span>
                {visible.length} document{visible.length === 1 ? "" : "s"}
              </span>
            )}
          </div>
          {visible.length === 0 ? (
            <EmptyState compact icon="search" title="Nothing matches" body="Try another search or clear the filters." />
          ) : (
            <ul className="divide-y divide-line">
              {visible.map((d, i) => (
                <YearGroup key={d.id} doc={d} prev={visible[i - 1]} show={!reviewing}>
                  <DocRow
                    doc={d}
                    selected={selected.has(d.id)}
                    editable={reviewing}
                    accountLabel={describeAccount(d, accountName)}
                    accountOptions={accountOptions}
                    onToggle={toggle}
                    onOpen={open}
                  />
                </YearGroup>
              ))}
            </ul>
          )}
        </Card>
      )}

      {openDoc && (
        <DocumentSheet key={openDoc.id} doc={openDoc} accountOptions={accountOptions} onClose={() => setOpenId(null)} />
      )}
    </div>
  );
}

function describeAccount(d: DocumentListItem, names: Map<number, string>): string | null {
  if (d.statementAccounts.length) return d.statementAccounts.map((a) => a.name).join(", ");
  return d.accountId ? (names.get(d.accountId) ?? null) : null;
}

function YearGroup({
  doc,
  prev,
  show,
  children,
}: {
  doc: DocumentListItem;
  prev?: DocumentListItem;
  show: boolean;
  children: React.ReactNode;
}) {
  if (!show || (prev && prev.year === doc.year)) return <>{children}</>;
  return (
    <>
      <li className="bg-sunken px-4 py-1.5 text-xs font-semibold tracking-wide text-fg-2">{doc.year}</li>
      {children}
    </>
  );
}

function periodLabel(d: DocumentListItem): string | null {
  if (d.kind === "tax" && d.taxYear) return `Tax year ${d.taxYear}`;
  if (d.periodStart && d.periodEnd) return `${formatDate(d.periodStart)} – ${formatDate(d.periodEnd)}`;
  if (d.periodEnd) return formatDate(d.periodEnd);
  return null;
}

const DocRow = memo(function DocRow({
  doc,
  selected,
  editable,
  accountLabel,
  accountOptions,
  onToggle,
  onOpen,
}: {
  doc: DocumentListItem;
  selected: boolean;
  editable: boolean;
  accountLabel: string | null;
  accountOptions: SelectOption[];
  onToggle: (id: number) => void;
  onOpen: (id: number) => void;
}) {
  const meta = KIND_META[doc.kind] ?? KIND_META.other;
  const period = periodLabel(doc);
  return (
    <li className={cx("flex items-start gap-3 px-4 py-3", selected && "bg-accent-soft")}>
      <Checkbox aria-label={`Select ${doc.title}`} checked={selected} onChange={() => onToggle(doc.id)} className="mt-0.5" />
      <Icon name={meta.icon} size={18} className="mt-0.5 shrink-0 text-fg-3" />
      <div className="min-w-0 flex-1">
        {editable ? (
          <InlineEditor doc={doc} accountOptions={accountOptions} />
        ) : (
          <button type="button" className="block w-full min-w-0 text-left" onClick={() => onOpen(doc.id)}>
            <div className="truncate font-medium">{doc.title}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-3">
              {accountLabel && <span>{accountLabel}</span>}
              {period && <span>{period}</span>}
              <span className="truncate">{doc.originalFilename}</span>
              <span>{formatBytes(doc.byteSize)}</span>
            </div>
          </button>
        )}
      </div>
      {!editable && <Badge label={meta.label} color={meta.color} size="sm" className="mt-0.5 hidden shrink-0 sm:inline-flex" />}
      <a
        href={`/api/documents/${doc.id}`}
        target="_blank"
        rel="noopener"
        className="mp-btn mp-iconbtn mp-btn--ghost mp-btn--sm shrink-0"
        aria-label={`Open ${doc.title}`}
        title="Open"
      >
        <Icon name="external-link" size={16} />
      </a>
    </li>
  );
});

/** Review-mode row: each field saves as soon as it changes. */
function InlineEditor({ doc, accountOptions }: { doc: DocumentListItem; accountOptions: SelectOption[] }) {
  const [title, setTitle] = useState(doc.title);
  const [year, setYear] = useState(doc.taxYear ? String(doc.taxYear) : "");
  const [error, setError] = useState<string | null>(null);
  const [saving, startSave] = useTransition();

  function save(patch: DocumentPatch) {
    setError(null);
    startSave(async () => {
      const r = await updateDocuments([doc.id], patch);
      if (!r.ok) setError(r.error ?? "Could not save");
    });
  }

  const statementAccount = doc.statementAccounts.length > 1;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Input
          aria-label="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title.trim() && title !== doc.title && save({ title })}
          className="min-w-0 flex-1"
        />
        {saving && <Icon name="loader-circle" size={14} className="shrink-0 animate-spin text-fg-3" />}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[10rem_1fr_7rem]">
        <Select
          aria-label="Type"
          value={doc.kind}
          onChange={(e) => save({ kind: e.target.value as DocumentKind })}
          options={KIND_OPTIONS}
        />
        {statementAccount ? (
          <div className="flex items-center text-sm text-fg-2">{doc.statementAccounts.map((a) => a.name).join(", ")}</div>
        ) : (
          <Select
            aria-label="Account"
            value={doc.accountId ? String(doc.accountId) : ""}
            onChange={(e) => save({ accountId: e.target.value ? Number(e.target.value) : null })}
            options={accountOptions}
          />
        )}
        <Input
          aria-label="Year"
          placeholder="Year"
          inputMode="numeric"
          value={year}
          onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))}
          onBlur={() => {
            const next = year ? Number(year) : null;
            if (next !== doc.taxYear && (next === null || year.length === 4)) save({ taxYear: next });
          }}
        />
      </div>
      <div className="text-xs text-fg-3">
        {doc.originalFilename} · {formatBytes(doc.byteSize)}
        {periodLabel(doc) && doc.kind !== "tax" ? ` · ${periodLabel(doc)}` : ""}
      </div>
      {error && <div className="text-xs text-danger">{error}</div>}
    </div>
  );
}

/** Set type / account / year on every selected document at once, or delete them. */
function BulkBar({ ids, accountOptions, onDeleted }: { ids: number[]; accountOptions: SelectOption[]; onDeleted: () => void }) {
  const [kind, setKind] = useState("");
  const [account, setAccount] = useState("__keep");
  const [year, setYear] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const patch: DocumentPatch = {
    ...(kind && { kind }),
    ...(account !== "__keep" && { accountId: account ? Number(account) : null }),
    ...(year.length === 4 && { taxYear: Number(year) }),
  };
  const hasPatch = Object.keys(patch).length > 0;

  function apply() {
    setError(null);
    start(async () => {
      const r = await updateDocuments(ids, patch);
      if (r.ok) {
        setKind("");
        setAccount("__keep");
        setYear("");
      } else setError(r.error ?? "Could not update");
    });
  }

  function remove() {
    setError(null);
    start(async () => {
      const r = await deleteDocuments(ids);
      if (r.ok) {
        setConfirm(false);
        onDeleted();
      } else setError(r.error ?? "Could not delete");
    });
  }

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <span className="mr-1 font-medium text-fg">{ids.length} selected</span>
      <Select
        aria-label="Set type"
        value={kind}
        onChange={(e) => setKind(e.target.value)}
        options={[{ value: "", label: "Type: keep" }, ...KIND_OPTIONS]}
        className="h-9 w-auto"
      />
      <Select
        aria-label="Set account"
        value={account}
        onChange={(e) => setAccount(e.target.value)}
        options={[{ value: "__keep", label: "Account: keep" }, ...accountOptions]}
        className="h-9 w-auto max-w-56"
      />
      <Input
        aria-label="Set year"
        placeholder="Year"
        inputMode="numeric"
        value={year}
        onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))}
        className="h-9 w-20"
      />
      <Button size="sm" disabled={!hasPatch} loading={pending && !confirm} onClick={apply}>
        Apply
      </Button>
      <div className="ml-auto flex items-center gap-2">
        {confirm ? (
          <>
            <span className="text-fg-2">Delete {ids.length} for good?</span>
            <Button size="sm" variant="danger" loading={pending} onClick={remove}>
              Delete
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Keep
            </Button>
          </>
        ) : (
          <IconButton size="sm" icon="trash-2" label={`Delete ${ids.length} selected`} onClick={() => setConfirm(true)} />
        )}
      </div>
      {error && <div className="w-full text-danger">{error}</div>}
    </div>
  );
}
