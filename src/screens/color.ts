/** #rgb / #rrggbb / #rrggbbaa → #rrggbb, for <input type="color">. */
export function toPickerHex(c: string | undefined): string {
  if (!c) return "#000000";
  if (/^#[0-9a-f]{3}$/i.test(c)) return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`.toLowerCase();
  return c.slice(0, 7).toLowerCase();
}

/** Keep any alpha suffix when the picker changes the RGB part. */
export function fromPicker(hex: string, prev: string | undefined): string {
  const alpha = prev && /^#[0-9a-f]{8}$/i.test(prev) ? prev.slice(7) : "";
  return hex + alpha;
}
