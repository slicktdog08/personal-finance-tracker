"use client";

import { useRef, useState } from "react";
import { Button, Icon, cx } from "@/components/ds";
import { uploadDocuments, type UploadResult } from "@/server/actions/documents";
import { batchFiles, toPayload } from "@/lib/file-upload";
import { ACCEPT, formatBytes } from "./kinds";

const MAX_BYTES = 25 * 1024 * 1024;

type FileStatus =
  | { state: "queued" }
  | { state: "uploading" }
  | { state: "done"; existed: boolean }
  | { state: "failed"; error: string };

interface Entry {
  key: string;
  name: string;
  size: number;
  status: FileStatus;
}

/**
 * Drop or pick any number of files. They go up in request-sized batches; each file reports its
 * own result, and a failure never stops the rest. `onUploaded` gets the ids that were stored
 * (new or already in the vault) once the whole drop is done, for the review list.
 */
export interface UploadFailure {
  name: string;
  error: string;
}

export interface UploadSummary {
  /** Files that couldn't be stored, and why. */
  failures: UploadFailure[];
  /** Files whose exact bytes were already in the vault (the existing document is reused). */
  already: string[];
}

export function Uploader({
  disabled,
  onUploaded,
}: {
  disabled?: boolean;
  /** Stored ids (new or already in the vault), plus what didn't go as expected. */
  onUploaded: (ids: number[], summary: UploadSummary) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);

  const setStatus = (keys: string[], status: FileStatus | ((k: string) => FileStatus)) =>
    setEntries((list) =>
      list.map((e) => (keys.includes(e.key) ? { ...e, status: typeof status === "function" ? status(e.key) : status } : e)),
    );

  async function start(fileList: FileList | File[]) {
    const files = [...fileList];
    if (!files.length || busy) return;
    const stamp = Date.now();
    const all: Entry[] = files.map((f, i) => ({
      key: `${stamp}-${i}`,
      name: f.name,
      size: f.size,
      status: f.size > MAX_BYTES ? { state: "failed", error: "Larger than 25 MB" } : { state: "queued" },
    }));
    setEntries(all);
    setBusy(true);

    const keyOf = new Map(files.map((f, i) => [f, all[i].key]));
    const sendable = files.filter((f) => f.size <= MAX_BYTES);
    const stored: number[] = [];
    const failures: UploadFailure[] = files
      .filter((f) => f.size > MAX_BYTES)
      .map((f) => ({ name: f.name, error: "Larger than 25 MB" }));
    const already: string[] = [];
    for (const batch of batchFiles(sendable)) {
      const keys = batch.map((f) => keyOf.get(f)!);
      setStatus(keys, { state: "uploading" });
      let results: UploadResult[];
      try {
        results = await uploadDocuments(await toPayload(batch));
      } catch (e) {
        const error = e instanceof Error ? e.message : "Upload failed";
        setStatus(keys, { state: "failed", error });
        failures.push(...batch.map((f) => ({ name: f.name, error })));
        continue;
      }
      const byKey = new Map(keys.map((k, i) => [k, results[i]]));
      setStatus(keys, (k) => {
        const r = byKey.get(k);
        if (!r) return { state: "failed", error: "No response" };
        return r.ok ? { state: "done", existed: !!r.existed } : { state: "failed", error: r.error ?? "Upload failed" };
      });
      batch.forEach((f, i) => {
        const r = results[i];
        if (r?.ok && r.id) {
          stored.push(r.id);
          if (r.existed) already.push(f.name);
        } else failures.push({ name: f.name, error: r?.error ?? "No response" });
      });
    }
    setBusy(false);
    if (input.current) input.current.value = "";
    // With nothing stored the status list stays up and says why; otherwise the review takes over.
    if (stored.length) onUploaded([...new Set(stored)], { failures, already });
  }

  const done = entries.filter((e) => e.status.state === "done").length;
  const failed = entries.filter((e) => e.status.state === "failed").length;

  return (
    <div className="space-y-3">
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled}
        onClick={() => !disabled && input.current?.click()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            input.current?.click();
          }
        }}
        onDragOver={(e) => {
          if (disabled) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (!disabled) start(e.dataTransfer.files);
        }}
        className={cx(
          "flex flex-col items-center justify-center gap-2 rounded-card border-2 border-dashed px-4 py-8 text-center transition-colors",
          disabled ? "cursor-not-allowed border-line opacity-60" : "cursor-pointer border-line hover:border-accent",
          over && "border-accent bg-accent-soft",
        )}
      >
        <Icon name="file-up" size={28} className="text-fg-3" />
        <div className="text-sm font-medium">Drop files here, or click to choose</div>
        <div className="text-xs text-fg-3">PDF, PNG, JPEG or HEIC · up to 25 MB each · as many as you like</div>
        <input
          ref={input}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          disabled={disabled}
          onChange={(e) => e.target.files && start(e.target.files)}
        />
      </div>

      {entries.length > 0 && (
        <div className="rounded-card border border-line">
          <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2 text-sm">
            <span className="font-medium">
              {busy
                ? `Uploading ${done + failed} of ${entries.length}…`
                : `${done} stored${failed ? ` · ${failed} failed` : ""}`}
            </span>
            {!busy && (
              <Button size="sm" variant="ghost" onClick={() => setEntries([])}>
                Clear
              </Button>
            )}
          </div>
          <ul className="max-h-64 divide-y divide-line overflow-y-auto">
            {entries.map((e) => (
              <li key={e.key} className="flex items-center gap-2 px-3 py-1.5 text-sm">
                <StatusIcon status={e.status} />
                <span className="min-w-0 flex-1 truncate" title={e.name}>
                  {e.name}
                </span>
                <span className="shrink-0 text-xs text-fg-3">
                  {e.status.state === "failed"
                    ? e.status.error
                    : e.status.state === "done" && e.status.existed
                      ? "Already stored"
                      : formatBytes(e.size)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function StatusIcon({ status }: { status: FileStatus }) {
  switch (status.state) {
    case "queued":
      return <Icon name="clock-3" size={14} className="shrink-0 text-fg-3" />;
    case "uploading":
      return <Icon name="loader-circle" size={14} className="shrink-0 animate-spin text-fg-3" />;
    case "done":
      return <Icon name="circle-check" size={14} className="shrink-0 text-income" />;
    case "failed":
      return <Icon name="circle-alert" size={14} className="shrink-0 text-danger" />;
  }
}
