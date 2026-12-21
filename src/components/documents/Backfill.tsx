"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, Icon, IconButton, Notice, Select, cx } from "@/components/ds";
import { applyBackfill, matchBackfill, type BackfillFile } from "@/server/actions/documents-backfill";
import type { BackfillAction, FileStatus } from "@/server/lib/documents/backfill";
import { formatDate } from "@/server/lib/period";
import { batchFiles, toPayload } from "@/lib/file-upload";
import { handOffToImport } from "@/lib/import-handoff";

const STATUS_META: Record<FileStatus, { label: string; color: string }> = {
  matched: { label: "Imported", color: "#059669" },
  partial: { label: "Partly imported", color: "#d97706" },
  covered: { label: "Account has this period", color: "#2563eb" },
  "not-imported": { label: "Never imported", color: "#db2777" },
  unrecognized: { label: "Not a known statement", color: "#6b7280" },
};

const ACTION_LABEL: Record<BackfillAction, string> = {
  attach: "Attach to its import",
  store: "Store only",
  import: "Import it",
  skip: "Skip",
};

function actionsFor(f: BackfillFile): BackfillAction[] {
  switch (f.status) {
    case "matched":
    case "partial":
      return ["attach", "store", "skip"];
    case "covered":
      return ["store", "import", "skip"];
    case "not-imported":
      return ["store", "import", "skip"];
    default:
      return ["store", "skip"];
  }
}

interface Row {
  key: string;
  file: File;
  result: BackfillFile;
}

/**
 * Drop the statements that were imported before Documents existed. Each is matched to the
 * import it produced and attached to it; anything the app can't place waits for a decision:
 * store it, send it to Import, or skip it.
 */
export function Backfill({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [choice, setChoice] = useState<Record<string, BackfillAction | "">>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [applying, setApplying] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  async function read(list: FileList | File[]) {
    const files = [...list].filter((f) => f.size <= 25 * 1024 * 1024);
    if (!files.length) return;
    setError(null);
    setDone(null);
    setProgress({ done: 0, total: files.length });
    const stamp = Date.now();
    let n = 0;
    for (const batch of batchFiles(files)) {
      let results: BackfillFile[];
      try {
        results = await matchBackfill(await toPayload(batch));
      } catch (e) {
        results = batch.map((f) => ({ name: f.name, ok: false, error: e instanceof Error ? e.message : "Upload failed" }));
      }
      const added: Row[] = batch.map((file, i) => ({ key: `${stamp}-${n + i}`, file, result: results[i] }));
      n += batch.length;
      setRows((r) => [...r, ...added]);
      setChoice((c) => {
        const next = { ...c };
        for (const a of added) next[a.key] = a.result.ok && !a.result.alreadyLinked ? (a.result.defaultAction ?? "") : "";
        return next;
      });
      setProgress({ done: n, total: files.length });
    }
    setProgress(null);
    if (input.current) input.current.value = "";
  }

  const actionable = rows.filter((r) => r.result.ok && !r.result.alreadyLinked);
  const undecided = actionable.filter((r) => !choice[r.key]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) {
      const k = !r.result.ok ? "failed" : r.result.alreadyLinked ? "linked" : (r.result.status ?? "failed");
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [rows]);

  function setAll(status: FileStatus[], action: BackfillAction) {
    setChoice((c) => {
      const next = { ...c };
      for (const r of actionable) {
        if (r.result.status && status.includes(r.result.status) && actionsFor(r.result).includes(action)) next[r.key] = action;
      }
      return next;
    });
  }

  async function apply() {
    setError(null);
    setApplying(true);
    const decided = actionable.filter((r) => choice[r.key]);
    const toImport = decided.filter((r) => choice[r.key] === "import");
    const rest = decided.filter((r) => choice[r.key] !== "import");
    const totals = { attached: 0, stored: 0, skipped: 0 };
    const errors: string[] = [];
    for (let i = 0; i < rest.length; i += 25) {
      const chunk = rest.slice(i, i + 25);
      try {
        const r = await applyBackfill(chunk.map((x) => ({ documentId: x.result.documentId!, action: choice[x.key] as BackfillAction })));
        totals.attached += r.attached;
        totals.stored += r.stored;
        totals.skipped += r.skipped;
        errors.push(...r.errors);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    const handled = new Set(rest.map((r) => r.key));
    setRows((list) => list.filter((r) => !handled.has(r.key)));
    setApplying(false);
    if (errors.length) setError(errors.slice(0, 5).join(" · "));
    const parts = [
      totals.attached && `${totals.attached} attached to their imports`,
      totals.stored && `${totals.stored} stored`,
      totals.skipped && `${totals.skipped} skipped`,
    ].filter(Boolean);
    setDone(parts.length ? `Done: ${parts.join(", ")}.` : null);
    if (toImport.length) {
      // The Import page reads them as if dropped there; committing keeps each PDF in Documents.
      handOffToImport(toImport.map((r) => r.file));
      router.push("/import");
    }
  }

  const busy = progress !== null || applying;
  const importCount = actionable.filter((r) => choice[r.key] === "import").length;

  return (
    <Card
      title="Attach statements you already imported"
      action={<IconButton icon="x" label="Close" size="sm" onClick={onClose} disabled={busy} />}
    >
      <div className="space-y-4">
        <p className="text-sm text-fg-2">
          Drop the statement PDFs you imported before Documents existed — a whole folder is fine. Each one is matched to the
          transactions it brought in and kept with them. Nothing is imported again, and nothing changes until you press Apply.
        </p>

        <div
          role="button"
          tabIndex={busy ? -1 : 0}
          aria-disabled={busy}
          onClick={() => !busy && input.current?.click()}
          onKeyDown={(e) => {
            if (!busy && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              input.current?.click();
            }
          }}
          onDragOver={(e) => {
            if (busy) return;
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (!busy) read(e.dataTransfer.files);
          }}
          className={cx(
            "flex flex-col items-center justify-center gap-1.5 rounded-card border-2 border-dashed px-4 py-6 text-center",
            busy ? "cursor-progress border-line" : "cursor-pointer border-line hover:border-accent",
            over && "border-accent bg-accent-soft",
          )}
        >
          <Icon name={progress ? "loader-circle" : "file-up"} size={24} className={cx("text-fg-3", progress && "animate-spin")} />
          <div className="text-sm font-medium">
            {progress ? `Reading ${progress.done} of ${progress.total}…` : "Drop statement PDFs here, or click to choose"}
          </div>
          <input
            ref={input}
            type="file"
            multiple
            accept="application/pdf,.pdf"
            className="hidden"
            onChange={(e) => e.target.files && read(e.target.files)}
          />
        </div>

        {done && <Notice tone="ok">{done}</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}

        {rows.length > 0 && (
          <>
            <div className="flex flex-wrap gap-2 text-xs">
              {(["matched", "partial", "covered", "not-imported", "unrecognized"] as FileStatus[]).map((s) =>
                counts.get(s) ? (
                  <Badge key={s} label={`${STATUS_META[s].label} · ${counts.get(s)}`} color={STATUS_META[s].color} size="sm" />
                ) : null,
              )}
              {counts.get("linked") ? <Badge label={`Already in Documents · ${counts.get("linked")}`} color="#6b7280" size="sm" /> : null}
              {counts.get("failed") ? <Badge label={`Couldn't read · ${counts.get("failed")}`} color="#dc2626" size="sm" /> : null}
            </div>

            {(counts.get("not-imported") || counts.get("unrecognized") || counts.get("covered")) && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-fg-2">Not imported:</span>
                <Button size="sm" variant="secondary" onClick={() => setAll(["not-imported", "covered", "unrecognized"], "store")}>
                  Store all
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setAll(["not-imported", "covered"], "import")}>
                  Import all
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAll(["not-imported", "covered", "unrecognized"], "skip")}>
                  Skip all
                </Button>
              </div>
            )}

            <ul className="divide-y divide-line rounded-card border border-line">
              {rows.map((r) => (
                <BackfillRow
                  key={r.key}
                  row={r}
                  value={choice[r.key] ?? ""}
                  onChange={(v) => setChoice((c) => ({ ...c, [r.key]: v }))}
                />
              ))}
            </ul>

            <div className="flex flex-wrap items-center justify-end gap-3">
              {undecided.length > 0 && (
                <span className="text-sm text-warn">
                  {undecided.length} file{undecided.length === 1 ? "" : "s"} still need{undecided.length === 1 ? "s" : ""} a decision
                  (not kept unless you choose).
                </span>
              )}
              <Button
                loading={applying}
                disabled={busy || actionable.length === undecided.length}
                onClick={apply}
              >
                {importCount ? `Apply and import ${importCount}` : "Apply"}
              </Button>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}

function BackfillRow({ row, value, onChange }: { row: Row; value: BackfillAction | ""; onChange: (v: BackfillAction | "") => void }) {
  const f = row.result;
  if (!f.ok) {
    return (
      <li className="flex items-center gap-3 px-3 py-2 text-sm">
        <Icon name="circle-alert" size={16} className="shrink-0 text-danger" />
        <span className="min-w-0 flex-1 truncate">{f.name}</span>
        <span className="text-xs text-danger">{f.error}</span>
      </li>
    );
  }
  const meta = f.status ? STATUS_META[f.status] : null;
  const accounts = [...new Set((f.sections ?? []).map((s) => s.accountName ?? (s.accountNumber ? `··${s.accountNumber}` : null)).filter(Boolean))];
  const needsChoice = !f.alreadyLinked && !value;
  return (
    <li className={cx("flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 text-sm", needsChoice && "bg-warn-soft")}>
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{f.title ?? f.name}</span>
          {meta && !f.alreadyLinked && <Badge label={meta.label} color={meta.color} size="sm" className="shrink-0" />}
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-fg-3">
          {accounts.length > 0 && <span>{accounts.join(", ")}</span>}
          {f.periodStart && f.periodEnd && (
            <span>
              {formatDate(f.periodStart)} – {formatDate(f.periodEnd)}
            </span>
          )}
          <span className="truncate">{f.name}</span>
        </div>
        <div className="mt-0.5 text-xs text-fg-2">{f.description}</div>
      </div>
      {f.alreadyLinked ? (
        <span className="text-xs text-fg-3">Nothing to do</span>
      ) : (
        <Select
          aria-label={`What to do with ${f.name}`}
          value={value}
          onChange={(e) => onChange(e.target.value as BackfillAction | "")}
          options={[{ value: "", label: "Choose…" }, ...actionsFor(f).map((a) => ({ value: a, label: ACTION_LABEL[a] }))]}
          className="h-9 w-auto"
        />
      )}
    </li>
  );
}
