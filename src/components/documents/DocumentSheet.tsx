"use client";

import { useState, useTransition } from "react";
import { Button, Field, Input, Notice, Select, Sheet, buttonClass, type SelectOption } from "@/components/ds";
import { useIsDesktop } from "@/components/ui/useMediaQuery";
import { deleteDocuments, updateDocuments } from "@/server/actions/documents";
import type { DocumentListItem } from "@/server/documents";
import { formatDate } from "@/server/lib/period";
import { KIND_META, KIND_OPTIONS, formatBytes } from "./kinds";

/** One document: preview, details to edit, download, delete. Holds its own form state. */
export function DocumentSheet({
  doc,
  accountOptions,
  onClose,
}: {
  doc: DocumentListItem;
  accountOptions: SelectOption[];
  onClose: () => void;
}) {
  const desktop = useIsDesktop();
  const [title, setTitle] = useState(doc.title);
  const [kind, setKind] = useState<string>(doc.kind);
  const [accountId, setAccountId] = useState(doc.accountId ? String(doc.accountId) : "");
  const [taxYear, setTaxYear] = useState(doc.taxYear ? String(doc.taxYear) : "");
  const [periodStart, setPeriodStart] = useState(doc.periodStart ?? "");
  const [periodEnd, setPeriodEnd] = useState(doc.periodEnd ?? "");
  const [notes, setNotes] = useState(doc.notes ?? "");
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, startSave] = useTransition();
  const [deleting, startDelete] = useTransition();

  const href = `/api/documents/${doc.id}`;
  const isPdf = doc.mimeType === "application/pdf";
  const isImage = doc.mimeType === "image/png" || doc.mimeType === "image/jpeg";

  function save() {
    setError(null);
    const year = taxYear.trim() ? Number(taxYear.trim()) : null;
    startSave(async () => {
      const r = await updateDocuments([doc.id], {
        title,
        kind,
        accountId: accountId ? Number(accountId) : null,
        taxYear: year,
        periodStart: periodStart || null,
        periodEnd: periodEnd || null,
        notes,
      });
      if (r.ok) onClose();
      else setError(r.error ?? "Could not save");
    });
  }

  function remove() {
    startDelete(async () => {
      const r = await deleteDocuments([doc.id]);
      if (r.ok) onClose();
      else setError(r.error ?? "Could not delete");
    });
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title={doc.title}
      wide
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          {confirmDelete ? (
            <div className="flex items-center gap-2">
              <span className="text-sm text-fg-2">Delete the file for good?</span>
              <Button size="sm" variant="danger" loading={deleting} onClick={remove}>
                Delete
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                Keep
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="ghost" icon="trash-2" onClick={() => setConfirmDelete(true)}>
              Delete
            </Button>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" loading={saving} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
          <span className="truncate" title={doc.originalFilename}>
            {doc.originalFilename}
          </span>
          <span className="text-fg-3">·</span>
          <span>{formatBytes(doc.byteSize)}</span>
          <span className="text-fg-3">·</span>
          <span>Added {formatDate(doc.createdAt.slice(0, 10))}</span>
          <div className="ml-auto flex gap-2">
            <a className={buttonClass({ variant: "secondary", size: "sm" })} href={href} target="_blank" rel="noopener">
              Open
            </a>
            <a className={buttonClass({ variant: "secondary", size: "sm" })} href={`${href}?download=1`}>
              Download
            </a>
          </div>
        </div>

        {/* Phones get Open instead: mobile browsers render a framed PDF as its first page only. */}
        {desktop && isPdf && (
          <iframe src={href} title={doc.title} className="h-[60vh] w-full rounded-card border border-line bg-white" />
        )}
        {isImage && (
          // eslint-disable-next-line @next/next/no-img-element -- served by our own authenticated route
          <img src={href} alt={doc.title} className="max-h-[60vh] w-full rounded-card border border-line object-contain" />
        )}

        {doc.statementAccounts.length > 0 && (
          <p className="text-sm text-fg-2">
            Statement for {doc.statementAccounts.map((a) => a.name).join(", ")}
            {doc.periodStart || doc.periodEnd ? `, ${formatDate(doc.periodStart)} – ${formatDate(doc.periodEnd)}` : ""}
          </p>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title" className="sm:col-span-2">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={255} />
          </Field>
          <Field label="Type">
            <Select value={kind} onChange={(e) => setKind(e.target.value)} options={KIND_OPTIONS} />
          </Field>
          <Field label="Account">
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)} options={accountOptions} />
          </Field>
          {kind === "tax" ? (
            <Field label="Tax year">
              <Input value={taxYear} onChange={(e) => setTaxYear(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" placeholder="2025" />
            </Field>
          ) : (
            <>
              <Field label="Period start">
                <Input type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} />
              </Field>
              <Field label="Period end">
                <Input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} />
              </Field>
            </>
          )}
          <Field label="Notes" className="sm:col-span-2">
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              className="mp-input h-auto w-full py-2 leading-normal"
              placeholder={`Anything worth remembering about this ${KIND_META[kind as keyof typeof KIND_META]?.label.toLowerCase() ?? "document"}`}
            />
          </Field>
        </div>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}
