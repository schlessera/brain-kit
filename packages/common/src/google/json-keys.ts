/**
 * Only scan text that JSON.parse has already accepted. Walk the original
 * spelling because parsing keeps only the last occurrence of a key, while
 * SQLite can return the first. Neither reading proves a Calendar audience
 * or a stored inverse. Decode key escapes before comparing names.
 */
export function namesAKeyTwice(text: string): boolean {
  // One entry per open container: an object's keys so far, or null for an array.
  const open: (Set<string> | null)[] = [];
  let atKey = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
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
