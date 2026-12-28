import { SetupNotice } from "@/components/SetupNotice";
import { Card, EmptyState, PageHeader } from "@/components/ds";
import { DocumentsView } from "@/components/documents/DocumentsView";
import { formatBytes } from "@/components/documents/kinds";
import { getDocumentsOverview } from "@/server/documents";
import { isDemoMode } from "@/server/lib/demo/mode";

export const dynamic = "force-dynamic";

export default async function DocumentsPage() {
  let overview;
  try {
    overview = await getDocumentsOverview();
  } catch (e) {
    return <SetupNotice error={e} />;
  }
  const { enabled, items, accounts, totalBytes, backend } = overview;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Documents"
        description={
          enabled
            ? `Statements you import land here on their own; add tax forms, loan papers and anything else you need to keep. ${items.length} stored · ${formatBytes(totalBytes)}${backend ? ` · ${backend === "s3" ? "S3" : "local disk"}, encrypted` : ""}.`
            : "Keep the statements behind your numbers, plus tax forms and loan papers, in one place."
        }
      />
      {enabled ? (
        <DocumentsView
          items={items}
          accounts={accounts}
          uploadsDisabled={isDemoMode() ? "Uploading documents is turned off in the demo." : null}
        />
      ) : (
        <Card>
          <EmptyState
            icon="lock"
            title="Document storage is off"
            body={
              <>
                Set <code>DOCUMENT_ENCRYPTION_KEY</code> (run <code>openssl rand -hex 32</code>) and restart. Every file is
                encrypted with it before it&apos;s stored, on local disk by default or in S3. Back the key up: without it
                the files can&apos;t be read. See <code>docs/documents.md</code>.
              </>
            }
          />
        </Card>
      )}
    </div>
  );
}
