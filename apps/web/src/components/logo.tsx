export function Logo({ size = "md" }: { size?: "md" | "lg" }) {
  const text = size === "lg" ? "text-[22px]" : "text-[16px]";
  const mark = size === "lg" ? 28 : 22;
  return (
    <div className="flex items-center gap-2.5 select-none">
      <svg width={mark} height={mark} viewBox="0 0 32 32" aria-hidden>
        <rect x="1" y="1" width="30" height="30" rx="8" fill="#0b0f16" stroke="#176BFF" strokeOpacity="0.6" />
        <path d="M8 20l5-6 4 3 7-8" fill="none" stroke="#347EFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="24" cy="9" r="2.2" fill="#176BFF" />
      </svg>
      <span className={`${text} font-semibold tracking-tight`}>
        GoStock<span className="text-[#347EFF]">.IA</span>
      </span>
    </div>
  );
}
