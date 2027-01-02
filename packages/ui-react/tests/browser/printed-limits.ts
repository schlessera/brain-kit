import type { WorkerLimitsStatus } from "@schlessera/brain-ui-sdk/protocol";

/**
 * Every line of `pane` that prints one of the host's resource limits, by its
 * name or by its value (#3139). It opens each closed disclosure first, so a
 * list behind one counts too. It reads what the pane says, not a marker that a
 * list there would have to carry.
 */
export async function printedLimits(
  pane: HTMLElement,
  limits: WorkerLimitsStatus | null,
): Promise<string[]> {
  const enforced = limits?.enforced ?? [];
  // Small numbers, such as a count of CPUs, stand in other lines too: those limits go by name.
  const values = enforced.map(({ value }) => String(value)).filter((value) => value.length > 3);
  if (!values.length) throw new Error("no worker limit was reported, so none could be printed");
  const names = [...enforced, ...(limits?.absent ?? [])].map(({ limit }) => `${limit}:`);
  for (const closed of pane.querySelectorAll<HTMLElement>("[aria-expanded=false]")) closed.click();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  return [...pane.querySelectorAll("*")]
    .filter((element) => !element.childElementCount)
    .map((element) => element.textContent.trim())
    .filter(
      (line) =>
        names.some((name) => line.startsWith(name)) ||
        values.some((value) => line.split(/[^\w.]+/u).includes(value)),
    );
}
