import { useEffect, useState } from "react";
import { useAppContext } from "../../contexts/AppContext";
import { listSkills } from "./api";

/** Skills with an approved version, as picker options (personal skills first). Empty while loading or on error. */
export function useApprovedSkillOptions(): { value: string; label: string }[] {
  const { authToken } = useAppContext();
  const [options, setOptions] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => {
    if (!authToken) return;
    let cancelled = false;
    listSkills(authToken)
      .then(skills => {
        if (cancelled) return;
        const usable = skills.filter(s => s.activeVersion !== null)
          .sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === "personal" ? -1 : 1));
        setOptions(usable.map(s => ({ value: s.skillId, label: s.scope === "default" ? `${s.name} (default)` : s.name })));
      })
      .catch(() => { if (!cancelled) setOptions([]); });
    return () => { cancelled = true; };
  }, [authToken]);
  return options;
}
