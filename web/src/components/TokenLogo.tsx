import { useState } from "react";

/** A market's logo from Phoenix's CDN, or its initials in a circle when there is none (or it fails to load). */
export function TokenLogo({ symbol, uri, size = 24 }: { symbol: string; uri?: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (uri && !broken)
    return <img src={uri} alt="" width={size} height={size} onError={() => setBroken(true)} className="shrink-0 rounded-full bg-secondary" style={{ width: size, height: size }} />;
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full bg-secondary font-semibold text-muted" style={{ width: size, height: size, fontSize: Math.max(8, size * 0.38) }}>
      {symbol.slice(0, 2)}
    </span>
  );
}
