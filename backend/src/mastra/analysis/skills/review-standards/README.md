# Review standards

Each `.md` file here is one built-in **review standard**: the positions a careful reviewer on one side expects for a
common kind of document. When a user asks for a review, LORA grades every position:

| Position the document matches | Shown as |
|---|---|
| Preferred | Green (acceptable) |
| Fallback | Yellow (negotiate) |
| Unacceptable | Red (escalate) |
| Not covered | Missing |

If no standard fits a document, or the user is on the other side, LORA writes a checklist for that document and side
instead, and labels it "generated".

**Status:** drafted from Anthropic's open legal plugin (Apache-2.0) and common practice. **Not reviewed by a lawyer.**
After a lawyer reviews a file, set `reviewed_by_lawyer: true`.

## File format

```markdown
---
id: services
title: Services agreement
applies_to: master services agreement; services agreement; statement of work
written_for: the customer
written_for_roles: customer; client; buyer
reviewed_by_lawyer: false
credit: Where the wording comes from
---

## Liability cap
- Group: risk
- Preferred: A full sentence: the position this side wants.
- Fallback: The weaker position still acceptable, or none.
- Unacceptable: What must be escalated, or none.
- Must cover: cap amount; exclusions; carve-outs
```

Rules:
- `id`: lower-case letters, digits and dashes, and unique across the folder.
- `written_for`: whose side the positions favour. `written_for_roles`: words that identify that side, matched against the user's side and role.
- Lists are separated by `;`.
- Write one `## Topic` section per position.
- `Preferred` must be a full sentence, because it is quoted when a result is shown.
- Positions that affect each other (a liability cap and the indemnities, say) share a `Group`, so they are checked together.
- Keep positions country-neutral. Where the answer depends on the country, say so in the position ("the answer depends on the country").
- A file that breaks these rules stops the server from loading the standards, and the error names the file and the field.
  `npm run test:analysis` checks every file.
