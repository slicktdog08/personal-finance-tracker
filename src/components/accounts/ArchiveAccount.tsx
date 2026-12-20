"use client";

import { useState, useTransition } from "react";
import { updateAccount } from "@/server/actions/accounts";
import { Button, Card, Icon, IconButton, cx } from "@/components/ds";

// Archiving an account keeps every balance, transaction and link — it only takes the account off
// the everyday lists (Accounts, Debts, the dashboard's card and loan widgets) and out of debt
// planning. Stored as accounts.active = false, which the budget and payoff math already skip.

/** Archive / unarchive toggle. `compact` renders an icon button (card headers). */
export function ArchiveAccountButton({
  accountId,
  archived,
  compact = false,
}: {
  accountId: number;
  archived: boolean;
  compact?: boolean;
}) {
  const [pending, start] = useTransition();
  const toggle = () => start(async () => { await updateAccount(accountId, { active: archived }); });
  if (compact)
    return (
      <IconButton
        size="sm"
        icon={archived ? "archive-restore" : "archive"}
        label={archived ? "Unarchive account" : "Archive account"}
        disabled={pending}
        onClick={toggle}
      />
    );
  return (
    <Button size="sm" variant="ghost" icon={archived ? "archive-restore" : "archive"} loading={pending} onClick={toggle}>
      {archived ? "Unarchive" : "Archive"}
    </Button>
  );
}

/** Collapsed-by-default card holding archived accounts at the bottom of a page. */
export function ArchivedSection({
  count,
  children,
  noun = "account",
  blurb = "Paid off or closed accounts, kept for history.",
}: {
  count: number;
  children: React.ReactNode;
  /** What's archived, singular — "account", "asset", "item". */
  noun?: string;
  blurb?: string;
}) {
  const [open, setOpen] = useState(false);
  if (count === 0) return null;
  return (
    <Card
      title="Archived"
      meta={`${count} ${noun}${count === 1 ? "" : "s"}`}
      icon={<Icon name="archive" size={15} className="text-fg-3" />}
      action={
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"}
          <Icon name="chevron-down" size={15} className={cx("transition-transform", open && "rotate-180")} />
        </Button>
      }
    >
      {open ? (
        <div className="space-y-3">
          <p className="text-xs text-fg-3">
            Kept for history — balances, values and transactions stay and still count toward net worth, but these
            are left out of the lists above and of debt planning.
          </p>
          {children}
        </div>
      ) : (
        <p className="text-xs text-fg-3">{blurb}</p>
      )}
    </Card>
  );
}
