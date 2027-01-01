import type { MouseEvent, ReactElement } from "react";

import { Button, type ButtonProps } from "../primitives/Button.js";
import { DecorativeButtonVisual } from "./button-visual.js";

type OptionalActionButtonProps = Omit<ButtonProps, "type" | "onClick"> & {
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
};

/**
 * Internal helper for existing composite kit components whose public callback
 * props are optional (#1474, ruling C): renders an actionable native `Button`
 * when `onClick` is supplied, and noninteractive markup with identical visuals
 * when omitted (for static/preview renders). Never exported publicly.
 */
export function OptionalActionButton({
  onClick,
  ...props
}: OptionalActionButtonProps): ReactElement {
  if (onClick) {
    return <Button {...props} onClick={onClick} />;
  }
  return (
    <DecorativeButtonVisual
      label={props.label}
      tone={props.tone}
      size={props.size}
      icon={props.icon}
      effect={props.effect}
      subtitle={props.subtitle}
      disabled={props.disabled}
      block={props.block}
      center={props.center}
      radius={props.radius}
      style={props.style}
    />
  );
}
