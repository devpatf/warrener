import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

/** QR code as crisp SVG (dark modules on a light tile, so phones scan it in both themes). */
export function QrCode({ value, size = 184, label, ecc = 'M' }: { value: string; size?: number; label: string; ecc?: 'L' | 'M' | 'Q' | 'H' }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, ecc);
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let path = '';
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
    return { d: path, n: count };
  }, [value, ecc]);
  const pad = 3;
  return (
    <svg width={size} height={size} viewBox={`${-pad} ${-pad} ${n + pad * 2} ${n + pad * 2}`} role="img" aria-label={label} shapeRendering="crispEdges" style={{ borderRadius: 8, background: '#fff', flex: 'none' }}>
      <path d={d} fill="#111" />
    </svg>
  );
}
