import { Icon } from "../primitives/Icon.js";
import { CalendarFrame } from "./CalendarEvent.js";
import { Field, plural } from "./shared.js";

type Slot = { time: string; duration?: string };
/** Positions are percentages of the requested window supplied by the host. */
type Position = { offset: number; width: number };
export type CalendarInterval = Slot & Position & { kind: "busy" | "free" };
export interface CalendarBusyGroup {
  label?: "Primary calendar";
  complete: boolean;
  intervals: readonly CalendarInterval[];
  /** The host inserts its assessment before interval index, in time order. */
  proposed?: Slot &
    Position & { index: number } & ({ fit: "fits" } | { fit: "overlaps"; conflict: string });
}
export type FreeBusyProps = { label: string; range: string; zone?: string | null } & (
  | { kind: "busy"; groups: readonly CalendarBusyGroup[] }
  | {
      kind: "suggestions";
      slots: readonly Slot[];
      omittedCount: number | null;
      truncated?: boolean;
    }
);

function SlotRow({ slot, kind }: { slot: Slot; kind: "busy" | "free" | "suggested" }) {
  return (
    <li className="bk-cal-slot" data-kind={kind}>
      <span aria-hidden="true">{kind === "busy" ? "■" : "□"}</span>
      <span>
        {kind} <strong>{slot.time}</strong>
        {slot.duration && ` · ${slot.duration}`}
      </span>
    </li>
  );
}

function position({ offset, width }: Position) {
  return { left: offset + "%", width: width + "%" };
}
function Group({
  group,
  index,
  range,
  multiple,
}: {
  group: CalendarBusyGroup;
  index: number;
  range: string;
  multiple: boolean;
}) {
  const { complete, intervals, label, proposed } = group;
  const busy = intervals.filter((i) => i.kind === "busy");
  const rows = intervals.map((slot, i) =>
    complete || slot.kind === "busy" ? <SlotRow key={i} slot={slot} kind={slot.kind} /> : null,
  );
  const show = proposed && (complete || proposed.fit === "overlaps");
  if (show)
    rows.splice(
      proposed.index,
      0,
      <li key="proposed" className="bk-cal-slot" data-kind={proposed.fit}>
        <span aria-hidden="true">◆</span>
        <span>
          Proposed {proposed.time} ·{" "}
          {proposed.fit === "fits" ? "fits" : `overlaps busy ${proposed.conflict}`}{" "}
          <Icon icon={proposed.fit === "fits" ? "confirm" : "failed"} size={13} />
        </span>
      </li>,
    );
  return (
    <div className="bk-cal-group">
      {(multiple || label) && (
        <h4>{label === "Primary calendar" ? <Field text={label} /> : `Calendar ${index + 1}`}</h4>
      )}
      {complete && (
        <div className="bk-cal-bar" data-calendar-bar="" aria-hidden="true">
          {busy.map((slot, i) => (
            <span key={i} style={position(slot)} />
          ))}
          {proposed && <span data-kind={proposed.fit} style={position(proposed)} />}
        </div>
      )}
      {!complete && <div className="bk-cal-note">Incomplete coverage · free time unknown.</div>}
      {complete && !intervals.length && <div className="bk-cal-note">Free all day, {range}.</div>}
      {(busy.length > 0 || show || (complete && intervals.length > 0)) && <ol>{rows}</ol>}
    </div>
  );
}

export function FreeBusy(props: FreeBusyProps) {
  return (
    <CalendarFrame
      heading={`${props.kind === "busy" ? "Free and busy" : "Suggested times"} · ${props.label}`}
      zone={props.zone}
    >
      <div className="bk-cal-range">{props.range}</div>
      {props.kind === "busy" ? (
        props.groups.map((group, i) => (
          <Group
            key={i}
            group={group}
            index={i}
            range={props.range}
            multiple={props.groups.length > 1}
          />
        ))
      ) : (
        <>
          {props.omittedCount !== 0 && (
            <div className="bk-cal-note">
              {props.omittedCount == null
                ? "Attendee coverage unknown"
                : plural(props.omittedCount, "attendee") + " omitted"}{" "}
              · joint availability unknown.
            </div>
          )}
          {props.slots.length ? (
            <ol>
              {props.slots.map((slot, i) => (
                <SlotRow key={i} kind="suggested" slot={slot} />
              ))}
            </ol>
          ) : (
            <div className="bk-cal-note">No suggestions returned.</div>
          )}
          {props.truncated && (
            <div className="bk-cal-note">Partial results · more suggestions may exist.</div>
          )}
        </>
      )}
    </CalendarFrame>
  );
}
