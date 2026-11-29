// Files handed from one screen to the PDF import wizard within the same browser session —
// Documents' backfill sends the statements that were never imported to /import. Module state
// survives client-side navigation; a full reload drops it, which is fine (re-drop the files).

let pending: File[] = [];

export function handOffToImport(files: File[]): void {
  pending = [...files];
}

export function hasImportHandoff(): boolean {
  return pending.length > 0;
}

/** The handed-off files, once: a second call returns nothing. */
export function takeImportHandoff(): File[] {
  const files = pending;
  pending = [];
  return files;
}
