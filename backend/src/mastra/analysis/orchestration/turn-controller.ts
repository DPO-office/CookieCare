import type { LeadContext } from "../tools/lead-tools.js";
import { checkpointKey, checkpointLine } from "./checkpoint.js";

/**
 * Code's view of the turn for the lead agent: what each specialist reported (its latest checkpoint), so the lead
 * decides from facts instead of guessing, and the rule that ends work which is going round in circles.
 */
export function turnStatus(ctx: LeadContext): string | null {
  const latest = new Map<string, NonNullable<LeadContext["checkpoints"]>[number]>();
  for (const c of ctx.checkpoints ?? []) latest.set(c.runId, c);
  if (!latest.size) return null;
  return "Work done in this message so far (from the system's records):\n" + [...latest.values()].map(checkpointLine).join("\n") +
    "\nChoose the next step from these; never start a new check to redo recorded work.";
}

/** The same checkpoint reported twice in this message: the work is not moving (code decides this, not the model). */
export function noProgress(ctx: LeadContext): boolean {
  const list = ctx.checkpoints ?? [];
  if (list.length < 2) return false;
  const last = checkpointKey(list.at(-1)!);
  return list.slice(0, -1).some(c => checkpointKey(c) === last) && list.at(-1)!.status !== "done";
}
