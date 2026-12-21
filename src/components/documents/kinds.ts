import type { IconName } from "@/components/ds";
import { DOCUMENT_KINDS, type DocumentKind } from "@/server/lib/documents/sniff";

export const KIND_META: Record<DocumentKind, { label: string; plural: string; color: string; icon: IconName }> = {
  statement: { label: "Statement", plural: "Statements", color: "#2563eb", icon: "file-spreadsheet" },
  tax: { label: "Tax form", plural: "Tax forms", color: "#059669", icon: "landmark" },
  loan: { label: "Loan", plural: "Loans", color: "#d97706", icon: "hand-coins" },
  insurance: { label: "Insurance", plural: "Insurance", color: "#7c3aed", icon: "shield-check" },
  receipt: { label: "Receipt", plural: "Receipts", color: "#db2777", icon: "shopping-bag" },
  other: { label: "Other", plural: "Other", color: "#6b7280", icon: "file-text" },
};

export const KIND_OPTIONS = DOCUMENT_KINDS.map((k) => ({ value: k, label: KIND_META[k].label }));

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export const ACCEPT = "application/pdf,image/png,image/jpeg,image/heic,image/heif,.pdf,.png,.jpg,.jpeg,.heic,.heif";
