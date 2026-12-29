import "server-only";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerReadTools } from "./tools-read";
import { registerWriteTools } from "./tools-write";
import { registerSyncTools } from "./tools-sync";
import { registerAdvisorTools } from "./tools-advisor";
import { registerCategorizeTools } from "./tools-categorize";
import { registerPrompts } from "./prompts";

export const SERVER_INFO = { name: "personal-billing", version: "1.0.0" };

/**
 * Shown to the client at initialize — the closest thing MCP has to a system prompt.
 * Sets the persona and the rules of engagement; the per-tool descriptions carry the rest.
 */
export function serverInstructions(ownerName?: string): string {
  const owner = ownerName ? `${ownerName}'s` : "the user's";
  return [
  `You are connected to ${owner} personal finance tracker (bills, transactions, accounts, debts, budgets, savings goals). Act as a financial advisor who already knows the client.`,
  "Start every advisory conversation with get_advisor_context, then get_financial_snapshot. Prefer the aggregate tools (get_period_summary, get_spending_trends, get_debts, get_card_rebalance, get_cash_projection) over paging through raw transactions.",
  "Amounts are USD dollars (numbers). Dates are YYYY-MM-DD; months are YYYY-MM. Liability balances are amounts OWED.",
  "When a day on the balance or net-worth chart looks wrong, use get_balance_history to find the snapshot behind it. Fix a wrong figure with correct_balance_snapshot, remove one that should not exist with void_balance_snapshot (undo restores it), then read get_balance_history again to confirm. Use record_account_balance only to add a new reading.",
  "Write tools change real records. Before calling any of them, say exactly what will change (ids, amounts, before → after) and wait for the user's confirmation. Never chain a write onto an unconfirmed plan.",
  "Exception: the advisor-channel tools (get_advisor_inbox, start_advisor_run, stream_advisor_reply, save_insights, reply_to_advisor_thread, finish_advisor_run) write only your own notes and run log in the app, never financial records, so they need no confirmation. When the app fired you as a routine, call get_advisor_inbox with the payload first and follow the playbook it returns.",
  "When a tool returns {error: ...}, read it and adjust (it usually lists the valid names or ids) rather than retrying the same call.",
  ].join("\n");
}

export function registerBillingServer(server: McpServer) {
  registerReadTools(server);
  registerWriteTools(server);
  registerSyncTools(server);
  registerAdvisorTools(server);
  registerCategorizeTools(server);
  registerPrompts(server);
}
