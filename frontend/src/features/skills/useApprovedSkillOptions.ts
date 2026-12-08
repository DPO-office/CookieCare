import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppContext } from "../../contexts/AppContext";
import { listSkills } from "./api";
import type { SkillSummary } from "./api";

export interface SkillOption {
  value: string;
  label: string;
  scope: SkillSummary["scope"];
  description: string;
}

function formatSkillLabel(name: string): string {
  return name.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Loads all skills visible to the user (personal + default), exposing both approved picker options
 * and pending drafts alongside a manual refresh trigger for inline uploads inside Analyze.
 */
export function useAnalyzeSkills() {
  const { authToken } = useAppContext();
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!authToken) {
      setSkills([]);
      return;
    }
    setLoading(true);
    try {
      const next = await listSkills(authToken);
      setSkills(next);
    } catch {
      // Keep previous list on transient error; picker modal surfaces errors directly on actions.
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const options = useMemo<SkillOption[]>(() => {
    return skills
      .filter((s) => s.activeVersion !== null)
      .sort((a, b) =>
        a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === "personal" ? -1 : 1
      )
      .map((s) => ({
        value: s.skillId,
        label: s.scope === "default" ? `${formatSkillLabel(s.name)} (default)` : formatSkillLabel(s.name),
        scope: s.scope,
        description: s.description,
      }));
  }, [skills]);

  const draftCount = useMemo(
    () => skills.filter((s) => s.latestStatus === "draft").length,
    [skills]
  );

  return { skills, options, draftCount, loading, refresh };
}

/** Skills with an approved version, as picker options (personal skills first). Empty while loading or on error. */
export function useApprovedSkillOptions(): { value: string; label: string }[] {
  const { options } = useAnalyzeSkills();
  return options;
}
