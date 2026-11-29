import { Check } from "lucide-react";
import { StepBadge } from "../../../shared/components/StepBadge";
import { VERSION_STEPS } from "../constants";

interface VersionStepperProps {
  /** Index of the current step in VERSION_STEPS. */
  current: number;
}

export function VersionStepper({ current }: VersionStepperProps) {
  return (
    <ol className="flex flex-wrap items-center gap-2" aria-label="Ingestion steps">
      {VERSION_STEPS.map((step, index) => {
        const done = index < current;
        const active = index === current;
        return (
          <li key={step.id} className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[12px] font-medium ${
                active ? "bg-[#111827] text-white" : done ? "bg-[#EEF2FF] text-[#4F5BD9]" : "bg-[#F7F8FB] text-[#98A2B3]"
              }`}
              aria-current={active ? "step" : undefined}
            >
              {done ? <Check className="h-3 w-3" strokeWidth={2.5} /> : <StepBadge>{index + 1}</StepBadge>}
              {step.label}
            </span>
            {index < VERSION_STEPS.length - 1 && <span className="h-px w-5 bg-[#E4E4E7]" aria-hidden />}
          </li>
        );
      })}
    </ol>
  );
}
