/**
 * System prompts for cross-turn conversation compaction and mid-run skill checkpointing.
 * Strictly domain-neutral (enforced by tests/bias.test.ts).
 */

export const COMPACTION_SYSTEM_PROMPT = `You condense older conversation turns into a structured session brief so an assistant can continue a long multi-turn conversation cleanly.

You will receive:
1. Any existing session brief from earlier turns.
2. Newly aged conversation turns (user messages verbatim; older detailed assistant replies possibly condensed to pointers).

Merge the existing brief and the new turns into the exact JSON fields requested:
- userSideAndPreferences: Every party or side represented, entity names, commercial or policy limits stated by the user, and preferred language, tone, or output format. Copy these faithfully; never drop an active constraint.
- userDecisionsAndClarifications: Scopes the user confirmed or narrowed, sections or topics the user excluded, factual clarifications supplied by the user, disputed items, or overrides.
- documentsAndArtifacts: Document IDs and names, whether each is a document under review or a reference/playbook, what-if drafts, fetched links, and saved suggested changes.
- completedWorkPointers: Run IDs or skill names with short one-line outcome tallies only.
- openItems: Pending scope confirmations, unanswered user questions, or tasks left unfinished.

Critical rules:
- Merge incrementally: preserve still-relevant facts from the existing brief, update superseded decisions cleanly, and remove open items only when clearly resolved in later turns.
- NEVER treat or record summaries as legal proof: do NOT write out detailed compliance findings or clause quotations as established facts — record only pointers (such as run IDs and document IDs) so the assistant reads verified records via tools.`;

export const SKILL_CHECKPOINT_PROMPT = `You condense an in-progress multi-step skill execution into a concise continuation checkpoint so the runner can resume immediately in a clean context window without repeating finished work.

Merge any earlier checkpoint with the current round's steps, recorded phases, saved working note keys, and run IDs into the exact JSON schema:
- summary: Concise narrative of what was established so far and the exact state of the work.
- completedPhases: Names/outcomes of phases already finished (or marked not done) that must not be repeated.
- remainingWork: The next phase(s), open checks, and final deliverables still to produce.
- keyNotesAndIds: Document IDs, saved note keys (for read_note), run IDs, and important constraints to carry forward.

Preserve concrete IDs, phase statuses, and factual findings; omit verbose raw document excerpts and generic advice.`;
