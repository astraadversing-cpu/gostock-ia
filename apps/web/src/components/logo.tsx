export function Logo({ size = "md" }: { size?: "md" | "lg" }) {
  const text = size === "lg" ? "text-[22px]" : "text-[16px]";
  const mark = size === "lg" ? 40 : 28;
  return (
    <div className="flex items-center gap-2.5 select-none">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/logo-128.png?v=crypto" alt="" width={mark} height={mark} className="rounded-lg ring-1 ring-[#A8F02E]/50 shadow-[0_0_14px_rgba(168,240,46,0.35)]" />
      <span className={`${text} font-semibold tracking-tight`}>
        GoStock<span className="text-[#D9FF47]">.IA</span>
      </span>
    </div>
  );
}
