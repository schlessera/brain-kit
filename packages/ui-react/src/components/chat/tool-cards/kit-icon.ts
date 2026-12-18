import { ICONS, type IconName } from "@schlessera/brain-ui-kit";

/** A kit icon key, or nothing when the model named one the kit lacks. */
export function kitIcon(name: string | undefined): IconName | undefined {
  // An own-property check: `"constructor" in ICONS` is true through the
  // prototype, and the kit would then try to render a function that is not
  // a component.
  return name !== undefined && Object.hasOwn(ICONS, name) ? (name as IconName) : undefined;
}
