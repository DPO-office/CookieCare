import type { ReviewSettings } from "../types";

interface ReviewSettingsBarProps {
  settings: ReviewSettings;
  parties: { name: string; roles: string[] }[];
  documents: { docId: string; name: string; isPlaybook?: boolean }[];
  suggestedJurisdiction?: string;
  disabled?: boolean;
  error?: string;
  onChange: (patch: ReviewSettings) => void;
}

const control =
  "w-full min-w-0 rounded-lg border border-[#E4E7EC] bg-white px-2.5 py-1.5 text-xs text-[#344054] focus-visible:outline-[#575BD6]";

export function ReviewSettingsBar({
  settings,
  parties,
  documents,
  suggestedJurisdiction,
  disabled,
  error,
  onChange,
}: ReviewSettingsBarProps) {
  const side = settings.ourSide || "";
  // Never offer a lone non-playbook contract under review as its own playbook.
  const playbookCandidates = documents.filter(
    (doc) => doc.isPlaybook || doc.docId === settings.playbookDocId || documents.length > 1
  );
  const selectedPlaybook = playbookCandidates.find((doc) => doc.docId === settings.playbookDocId);
  const options = parties.filter((p, i) => parties.findIndex((other) => other.name === p.name) === i);

  return (
    <fieldset disabled={disabled} className="w-full min-w-0">
      <legend className="sr-only">Review settings</legend>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[#475467]">
          My side
          <select
            className={control}
            value={side}
            onChange={(event) => {
              const value = event.target.value;
              onChange({
                ourSide: value || null,
                ourRole: options.find((p) => p.name === value)?.roles[0] ?? null,
              });
            }}
          >
            <option value="">Unspecified</option>
            {side && !options.some((p) => p.name === side) && <option value={side}>{side}</option>}
            {options.map((p) => (
              <option key={p.name} value={p.name}>
                {p.roles.length ? `${p.name} (${p.roles.join(", ")})` : p.name}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[#475467]">
          Country or jurisdiction
          <input
            key={settings.country ?? ""}
            className={control}
            placeholder={suggestedJurisdiction || "Unspecified"}
            maxLength={80}
            defaultValue={settings.country ?? ""}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (value !== (settings.country ?? "")) onChange({ country: value || null });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[#475467]">
          Strictness
          <select
            className={control}
            value={settings.strictness || "standard"}
            onChange={(event) =>
              onChange({ strictness: event.target.value as ReviewSettings["strictness"] })
            }
          >
            <option value="lenient">Lenient</option>
            <option value="standard">Standard</option>
            <option value="strict">Strict</option>
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[#475467]">
          Playbook
          <select
            className={control}
            value={selectedPlaybook?.docId ?? ""}
            disabled={disabled || playbookCandidates.length === 0}
            onChange={(event) => onChange({ playbookDocId: event.target.value || null })}
          >
            <option value="">
              {playbookCandidates.length === 0 ? "None (attach a playbook)" : "None"}
            </option>
            {playbookCandidates.map((doc) => (
              <option key={doc.docId} value={doc.docId}>
                {doc.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="mt-2.5 text-[11px] text-[#667085]">
        Review standard · {selectedPlaybook ? "Selected playbook" : "From the request"}
      </p>
      {error && (
        <p role="alert" className="mt-1.5 text-xs text-[#B42318]">
          {error}
        </p>
      )}
    </fieldset>
  );
}
