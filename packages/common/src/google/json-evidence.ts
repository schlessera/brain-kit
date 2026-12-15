/**
 * Only scan text that JSON.parse has already accepted. Walk the original
 * spelling because parsing keeps only the last occurrence of a key, while
 * SQLite can return the first. Neither reading proves a Calendar audience
 * or a stored inverse. Decode key escapes before comparing names.
 */
export function ambiguousJson(text: string, source: "calendar" | "ledger"): boolean {
  // One entry per open container: an object's keys so far, or null for an array.
  const open: (Set<string> | null)[] = [];
  let atKey = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (atKey) {
        const keys = open.at(-1)!;
        const key = JSON.parse(text.slice(at, end + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        atKey = false;
      }
      at = end;
    } else if (source === "calendar" && (char === "-" || (char >= "0" && char <= "9"))) {
      let end = at + 1;
      while (end < text.length && /[0-9eE+.-]/.test(text[end]!)) end++;
      const token = text.slice(at, end);
      const n = Number(token);
      // A revision too large for exact integer comparisons, overflow,
      // underflow or rounding must never make different events compare equal.
      if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return true;
      if (String(n) !== token && decimal(token) !== decimal(String(n))) return true;
      at = end - 1;
    } else if (char === "{") {
      open.push(new Set());
      atKey = true;
    } else if (char === "[") open.push(null);
    else if (char === "}" || char === "]") {
      open.pop();
      atKey = false;
    } else if (char === ",") atKey = open.at(-1) instanceof Set;
  }
  return false;
}

/** Compare decimal values across equivalent spellings such as 0.5 and 5e-1. */
function decimal(token: string) {
  const [mantissa, exponent = "0"] = token.split(/[eE]/);
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = (whole!.replace("-", "") + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const significant = digits.slice(0, end);
  const power = Number(exponent) - fraction.length + digits.length - significant.length;
  return (token.startsWith("-") ? "-" : "") + significant + "e" + power;
}
