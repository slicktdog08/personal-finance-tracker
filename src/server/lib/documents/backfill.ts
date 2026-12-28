// Backfill: statements imported before the documents vault existed. The user drops the same
// PDFs again; each account section of each file is matched to what the import already wrote,
// and the file is attached to it. Nothing here touches transactions or balances.
//
// How a section is matched, strongest first:
//   rows     its transactions' dedup hashes are in `transactions` → the batches they landed in
//   filename an import batch of the same filename holds this account's rows inside the period
//            (the statement was imported under a different account number than it prints)
//   balance  balance-only statement: a statement snapshot exists at its closing date
//   covered  no import of this file, but the account has transactions for the period from
//            another source (bank sync, CSV) — the statement is still worth keeping
//   none     nothing in the app for it: it was never imported

export type SectionMatch = "rows" | "filename" | "balance" | "covered" | "none";

export interface BackfillSection {
  accountNumber: string;
  accountId: number | null;
  accountName: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  institution: string | null;
  txnCount: number;
  /** Of txnCount, how many are already in the app (by dedup hash). */
  matchedCount: number;
  batchIds: number[];
  match: SectionMatch;
}

export type FileStatus =
  /** Every section was imported: attach the file to its imports. */
  | "matched"
  /** Some of it is in the app, some isn't. Attach, and say how much is missing. */
  | "partial"
  /** Not imported as a file, but its account already has that period's transactions. */
  | "covered"
  /** Never imported. The user decides: store only, import it, or skip. */
  | "not-imported"
  /** No parser recognises it. Store it as a plain document, or skip. */
  | "unrecognized";

export type BackfillAction = "attach" | "store" | "import" | "skip";

export function fileStatus(sections: BackfillSection[], recognized: boolean): FileStatus {
  if (!recognized || !sections.length) return "unrecognized";
  const imported = (s: BackfillSection) => s.match === "rows" || s.match === "filename" || s.match === "balance";
  if (sections.every((s) => imported(s) && (s.match !== "rows" || s.matchedCount >= s.txnCount))) return "matched";
  if (sections.some(imported)) return "partial";
  if (sections.every((s) => s.match === "covered")) return "covered";
  if (sections.some((s) => s.match === "covered")) return "partial";
  return "not-imported";
}

/**
 * What happens to a file unless the user picks otherwise. Files the app can place are attached
 * or stored on their own; the rest wait for a decision (null), as the owner asked.
 */
export function defaultAction(status: FileStatus, alreadyLinked: boolean): BackfillAction | null {
  if (alreadyLinked) return "skip";
  switch (status) {
    case "matched":
    case "partial":
      return "attach";
    case "covered":
      return "store";
    case "not-imported":
    case "unrecognized":
      return null;
  }
}

/** One-line explanation for the review list. */
export function describeFile(status: FileStatus, sections: BackfillSection[]): string {
  const missing = sections.reduce((n, s) => n + Math.max(0, s.txnCount - s.matchedCount), 0);
  switch (status) {
    case "matched":
      return sections.some((s) => s.match === "filename")
        ? "Imported (matched by filename)"
        : sections.every((s) => s.match === "balance")
          ? "Imported (balances only)"
          : "Imported — every transaction is in the app";
    case "partial":
      return missing
        ? `Partly imported — ${missing} transaction${missing === 1 ? "" : "s"} not in the app`
        : "Partly imported";
    case "covered":
      return "Not imported as a file, but its account already has this period (bank sync or CSV)";
    case "not-imported":
      return "Never imported";
    case "unrecognized":
      return "Not a statement format the importer reads";
  }
}

/** A batch found by filename belongs to this section if its rows sit inside the period (±3 days). */
export function batchFitsPeriod(
  batch: { minDate: string | null; maxDate: string | null },
  periodStart: string | null,
  periodEnd: string | null,
): boolean {
  if (!batch.minDate || !batch.maxDate) return false;
  if (!periodStart || !periodEnd) return true; // nothing to check against; the filename has to do
  const pad = (iso: string, days: number) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  return batch.minDate >= pad(periodStart, -3) && batch.maxDate <= pad(periodEnd, 3);
}
