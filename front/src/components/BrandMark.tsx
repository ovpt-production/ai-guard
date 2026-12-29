import { cn } from "../ui/cn.ts";

export function BrandMark({
  compact = false,
  size,
  className,
}: {
  dark?: boolean;
  compact?: boolean;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const effectiveSize = size ?? (compact ? "sm" : "md");
  const imgHeight =
    effectiveSize === "lg" ? "h-10" : effectiveSize === "sm" ? "h-5 sm:h-7" : "h-8";

  return (
    <span
      data-testid="brand-mark"
      className={cn(
        "inline-flex shrink-0 items-center select-none whitespace-nowrap",
        className,
      )}
    >
      <picture className="ag-brand-light">
        <source srcSet="/logos/ai-guard-light.webp" type="image/webp" />
        <img
          src="/logos/ai-guard-light.png"
          alt="OVPT · AI-Guard"
          width={721}
          height={128}
          className={cn(imgHeight, "w-auto object-contain block")}
          decoding="async"
        />
      </picture>
      <picture className="ag-brand-dark">
        <source srcSet="/logos/ai-guard-dark.webp" type="image/webp" />
        <img
          src="/logos/ai-guard-dark.png"
          alt="OVPT · AI-Guard"
          width={721}
          height={128}
          className={cn(imgHeight, "w-auto object-contain block")}
          decoding="async"
        />
      </picture>
    </span>
  );
}
