import { useCallback, useEffect, useRef } from "react";

const focusLostToDocument = (): boolean => {
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement;
};

/**
 * Restores keyboard focus to whichever native `<button>` in a group was
 * focused when activated, once a transient `disabled` hold clears. Never
 * steals focus if the user moved focus or clicked elsewhere while disabled.
 */
export function useRestoreDisabledFocusGroup(disabled: boolean) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const pendingKey = useRef<string | null>(null);
  const sawDisabled = useRef(disabled);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const key = pendingKey.current;
      if (key === null) return;
      const target = buttons.current.get(key);
      if (event.target instanceof Node && event.target !== target) {
        pendingKey.current = null;
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const key = pendingKey.current;
      if (key === null) return;
      const target = buttons.current.get(key);
      if (
        event.target instanceof Node &&
        (!target || (event.target !== target && !target.contains(event.target)))
      ) {
        pendingKey.current = null;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  useEffect(() => {
    if (disabled) {
      sawDisabled.current = true;
      return;
    }
    const wasDisabled = sawDisabled.current;
    sawDisabled.current = false;
    const key = pendingKey.current;
    if (!wasDisabled || key === null) return;
    pendingKey.current = null;
    const button = buttons.current.get(key);
    if (button && button.isConnected && !button.disabled && focusLostToDocument()) {
      button.focus({ preventScroll: true });
    }
  }, [disabled]);

  const refFor = useCallback(
    (key: string) => (node: HTMLButtonElement | null) => {
      if (node) buttons.current.set(key, node);
      else buttons.current.delete(key);
    },
    [],
  );

  const arm = useCallback((key: string) => {
    const button = buttons.current.get(key);
    if (button && document.activeElement === button) {
      pendingKey.current = key;
    }
  }, []);

  return { refFor, arm };
}

/**
 * Restores keyboard focus to a single native `<button>` after a transient
 * `disabled` hold ends, without stealing focus moved elsewhere in the
 * meantime.
 */
export function useRestoreDisabledFocus(disabled: boolean) {
  const group = useRestoreDisabledFocusGroup(disabled);
  const ref = useCallback((node: HTMLButtonElement | null) => group.refFor("only")(node), [group]);
  const arm = useCallback(() => group.arm("only"), [group]);
  return { ref, arm };
}
