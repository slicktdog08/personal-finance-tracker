import type { DocumentKind } from "./sniff";

// First guess at what an uploaded file is, from its name and (for PDFs) its text. Statements a
// parser recognises are classified by the parser instead; this covers everything else. The
// user can always change it on the review list.

export interface Classification {
  kind: DocumentKind;
  taxYear: number | null;
  /** A clearer title than the filename when the form is recognised ("Form 1099-INT 2025"). */
  title: string | null;
}

const TAX_FORMS: { re: RegExp; label: (m: RegExpExecArray) => string }[] = [
  { re: /\b(?:form\s*)?1099[\s-]?(INT|DIV|B|R|NEC|MISC|G|K|SA|Q|C)\b/i, label: (m) => `Form 1099-${m[1].toUpperCase()}` },
  { re: /\b(?:form\s*)?1098[\s-]?(E|T)\b/i, label: (m) => `Form 1098-${m[1].toUpperCase()}` },
  { re: /\bW[\s-]?2\b/i, label: () => "Form W-2" },
  { re: /\bW[\s-]?4\b/i, label: () => "Form W-4" },
  { re: /\b(?:form\s*)?1098\b/i, label: () => "Form 1098" },
  { re: /\b(?:form\s*)?1099\b/i, label: () => "Form 1099" },
  { re: /\b(?:form\s*)?1095[\s-]?(A|B|C)\b/i, label: (m) => `Form 1095-${m[1].toUpperCase()}` },
  { re: /\b(?:form\s*)?5498\b/i, label: () => "Form 5498" },
  { re: /\b(?:form\s*)?1040\b/i, label: () => "Form 1040" },
];

const KEYWORDS: { kind: DocumentKind; re: RegExp }[] = [
  { kind: "tax", re: /\b(tax\s+return|irs|schedule\s+[a-z]\b|tax\s+year)/i },
  { kind: "statement", re: /\bstatement\b/i },
  { kind: "loan", re: /\b(loan|mortgage|promissory|amortization|closing\s+disclosure|lease)\b/i },
  { kind: "insurance", re: /\b(insurance|policy|declarations?\s+page|coverage)\b/i },
  { kind: "receipt", re: /\b(receipt|invoice|order\s+confirmation)\b/i },
];

function taxYearIn(s: string, now = new Date().getFullYear()): number | null {
  const tagged = /\b(?:tax\s+year|for\s+calendar\s+year|year)\s*:?\s*(20\d{2})\b/i.exec(s);
  if (tagged) return Number(tagged[1]);
  // Otherwise the latest plausible year mentioned (forms print the revision year too).
  const years = [...s.matchAll(/\b(20\d{2})\b/g)].map((m) => Number(m[1])).filter((y) => y >= 2000 && y <= now);
  return years.length ? Math.max(...years) : null;
}

export function classifyDocument(filename: string, text = ""): Classification {
  // The filename is the user's own label, so it wins over text on the page.
  const name = filename.replace(/[_.]+/g, " ");
  for (const src of [name, text.slice(0, 4000)]) {
    for (const f of TAX_FORMS) {
      const m = f.re.exec(src);
      if (m) {
        const year = taxYearIn(name) ?? taxYearIn(text.slice(0, 4000));
        return { kind: "tax", taxYear: year, title: year ? `${f.label(m)} ${year}` : f.label(m) };
      }
    }
  }
  for (const src of [name, text.slice(0, 2000)]) {
    const hit = KEYWORDS.find((k) => k.re.test(src));
    if (hit) return { kind: hit.kind, taxYear: hit.kind === "tax" ? taxYearIn(name) ?? taxYearIn(text) : null, title: null };
  }
  return { kind: "other", taxYear: null, title: null };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Robinhood statement · May 2026" — what a recognised statement is called instead of its filename. */
export function statementTitle(institution: string | null, periodEnd: string | null): string | null {
  const m = periodEnd ? /^(\d{4})-(\d{2})/.exec(periodEnd) : null;
  const when = m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : null;
  if (!institution && !when) return null;
  return [`${institution ?? "Bank"} statement`, when].filter(Boolean).join(" · ");
}
