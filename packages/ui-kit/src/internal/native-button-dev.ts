import { isValidElement, useEffect, type RefObject } from "react";

import { warnOnceDevelopment } from "./dev.js";

const INTERACTIVE_TAGS = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "switch",
  "checkbox",
  "radio",
  "slider",
  "spinbutton",
  "textbox",
  "combobox",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "tab",
  "treeitem",
]);

const INTERACTIVE_SELECTOR =
  'a[href], button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [role="spinbutton"], [role="textbox"], [role="combobox"], [role="listbox"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="treeitem"], [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

const FLOW_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIALOG",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

/** Inspect a React node tree for interactive elements (used for dev diagnostics). */
function hasInteractiveReactNode(node: unknown): boolean {
  if (
    node == null ||
    typeof node === "boolean" ||
    typeof node === "string" ||
    typeof node === "number"
  ) {
    return false;
  }
  if (Array.isArray(node)) return node.some(hasInteractiveReactNode);
  if (!isValidElement(node)) return false;
  const props = node.props as Record<string, unknown> | null;
  if (typeof node.type === "string") {
    const tag = node.type.toLowerCase();
    if (tag === "a" ? Boolean(props?.href) : INTERACTIVE_TAGS.has(tag)) return true;
  } else if (typeof props?.onClick === "function") {
    return true;
  }
  if (typeof props?.role === "string" && INTERACTIVE_ROLES.has(props.role)) return true;
  if (typeof props?.tabIndex === "number" && props.tabIndex >= 0) return true;
  if (
    props?.contentEditable === true ||
    props?.contentEditable === "" ||
    props?.contentEditable === "true"
  ) {
    return true;
  }
  return props?.children !== undefined && hasInteractiveReactNode(props.children);
}

/** Development diagnostic for an actionable ListRow receiving interactive trailing content. */
export function useListRowTrailingDiagnostic(
  active: boolean,
  ref: RefObject<HTMLElement | null>,
  props: object,
): void {
  const record = props as Record<string, unknown>;
  const propHasInteractive =
    active &&
    (hasInteractiveReactNode(record.trailing) ||
      hasInteractiveReactNode(record.children) ||
      hasInteractiveReactNode(record.actionLabel) ||
      hasInteractiveReactNode(record.value) ||
      hasInteractiveReactNode(record.toggle));

  useEffect(() => {
    if (!active) return;
    if (propHasInteractive || ref.current?.querySelector(INTERACTIVE_SELECTOR)) {
      warnOnceDevelopment(
        "ListRow: an actionable ListRow is a native <button> and cannot contain interactive trailing content. Render decorative trailing content as presentation only, or place an independent trailing control as a sibling outside the row.",
      );
    }
  }, [active, propHasInteractive, ref]);
}

/**
 * Shared development diagnostic for whole-button cards (`Surface` without
 * label, `LinkPreviewCard`, `SearchResultCard`): flags interactive or flow
 * descendants, and optionally an empty accessible name.
 */
export function useWholeButtonDiagnostic(
  component: string,
  active: boolean,
  ref: RefObject<HTMLElement | null>,
  options?: {
    checkEmptyName?: boolean;
    emptyNameMessage?: string;
    remedy?: string;
  },
): void {
  useEffect(() => {
    if (!active || !ref.current) return;
    const root = ref.current;
    const remedy = options?.remedy ? ` ${options.remedy}` : "";
    if (root.querySelector(INTERACTIVE_SELECTOR)) {
      warnOnceDevelopment(
        `${component}: a whole-button card cannot contain interactive descendants.${remedy}`,
      );
    }
    for (const descendant of root.querySelectorAll("*")) {
      if (descendant.closest(".bk-ghost-viewport")) continue;
      if (FLOW_TAGS.has(descendant.tagName)) {
        warnOnceDevelopment(
          `${component}: a whole-button card must contain only phrasing content (found <${descendant.tagName.toLowerCase()}>).${remedy}`,
        );
        break;
      }
    }
    if (options?.checkEmptyName) {
      const hasAriaName =
        Boolean(root.getAttribute("aria-label")?.trim()) ||
        Boolean(root.getAttribute("aria-labelledby")?.trim());
      const hasText = Boolean(root.textContent?.trim());
      if (!hasAriaName && !hasText) {
        warnOnceDevelopment(
          options.emptyNameMessage ??
            `${component}: an actionable ${component} without a label needs text content for its name.`,
        );
      }
    }
  });
}
