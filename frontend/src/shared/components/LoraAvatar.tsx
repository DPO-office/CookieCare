const LORA_MARK = "/images/logo/favicon.png";

/** LORA logo badge with an optional circular loading ring around the mark. */
export function LoraAvatar({
  isLoading = false,
  size = 26,
  className = "",
}: {
  isLoading?: boolean;
  size?: number;
  className?: string;
}) {
  const boxSize = size + 10;
  const center = boxSize / 2;
  const radius = boxSize / 2 - 1.5;

  return (
    <div
      className={`relative shrink-0 flex items-center justify-center ${className}`}
      style={{ width: boxSize, height: boxSize }}
    >
      {isLoading && (
        <svg
          className="absolute inset-0 w-full h-full animate-spin text-[#4F5BD9]"
          viewBox={`0 0 ${boxSize} ${boxSize}`}
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx={center}
            cy={center}
            r={radius}
            stroke="currentColor"
            strokeOpacity="0.16"
            strokeWidth="2"
          />
          <path
            d={`M ${center} ${center - radius} A ${radius} ${radius} 0 0 1 ${center + radius} ${center}`}
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      )}
      <img
        src={LORA_MARK}
        alt="LORA"
        width={size}
        height={size}
        className={`relative rounded-[7px] object-cover shadow-sm transition-transform duration-200 ${
          isLoading ? "scale-[0.88]" : ""
        }`}
        style={{ width: size, height: size }}
      />
    </div>
  );
}

export default LoraAvatar;
