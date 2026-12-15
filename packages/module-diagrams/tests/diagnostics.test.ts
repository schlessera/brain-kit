import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { checkDiagram } from "../src/check.js";

// Start from the shipped documents exercised by skill.test.ts. Mutate a fresh
// copy of the raw input, before the schema has given it a DiagramSpec type.
type Refusal = [
  reason: string,
  path: string,
  edit: (document: ReturnType<typeof parse>) => void,
  code?: string,
  message?: string,
];

function refusals(example: string, cases: Refusal[]) {
  const file = resolve(
    import.meta.dir,
    "../skills/diagram/references/examples",
    example + ".diagram.yaml",
  );
  const original = parse(readFileSync(file, "utf8"));
  for (const [reason, path, edit, code = "schema", message] of cases) {
    test(`${example} rejects ${reason}`, () => {
      const document = structuredClone(original);
      edit(document);
      const result = checkDiagram(JSON.stringify(document));
      // Require exactly the intended refusal. An earlier parser failure or
      // an unrelated geometry error must not satisfy the case.
      expect(result.errors).toEqual([{ path, code, message: message ?? expect.any(String) }]);
      expect(result.valid).toBe(false);
    });
  }
}

refusals("architecture", [
  ["obsolete version", "$.schema_version", (s) => (s.schema_version = 0)],
  ["unknown diagram type", "$.type", (s) => (s.type = "map")],
  ["numeric ID prefix", "$.id", (s) => (s.id = "1-voyage")],
  ["81-character ID", "$.id", (s) => (s.id = "a".repeat(81))],
  ["empty title", "$.title", (s) => (s.title = "")],
  ["61-character title", "$.title", (s) => (s.title = "a".repeat(61))],
  ["empty description", "$.desc", (s) => (s.desc = "")],
  ["oversized description", "$.desc", (s) => (s.desc = "a".repeat(2049))],
  ["unknown canvas preset", "$.size", (s) => (s.size = "wide")],
  ["empty wiki link", "$.link", (s) => (s.link = "[[]]")],
  ["inline style", "$.style", (s) => (s.style = "bold"), "unknown_field"],
  ["uppercase node ID", "$.nodes[0].id", (s) => (s.nodes[0].id = "Upper")],
  ["empty node label", "$.nodes[1].label", (s) => (s.nodes[1].label = "")],
  ["empty subtitle", "$.nodes[1].sub", (s) => (s.nodes[1].sub = "")],
  ["empty tag", "$.nodes[2].tag", (s) => (s.nodes[2].tag = "")],
  ["unknown role", "$.nodes[0].role", (s) => (s.nodes[0].role = "source")],
  ["multiline wiki link", "$.nodes[1].link", (s) => (s.nodes[1].link = "[[raft\nledger]]")],
  ["negative x coordinate", "$.nodes[0].at[0]", (s) => (s.nodes[0].at[0] = -4)],
  ["zero height", "$.nodes[1].size[1]", (s) => (s.nodes[1].size[1] = 0)],
  ["three coordinates", "$.nodes[2].at", (s) => (s.nodes[2].at = [64, 64, 64])],
  ["group shadowing a node", "$.groups[0].id", (s) => (s.groups[0].id = "hermes"), "duplicate_id"],
  ["empty group label", "$.groups[0].label", (s) => (s.groups[0].label = "")],
  ["empty group", "$.groups[0].members", (s) => (s.groups[0].members = [])],
  [
    "repeated member",
    "$.groups[0].members[1]",
    (s) => (s.groups[0].members[1] = "odysseus"),
    "duplicate_reference",
  ],
  [
    "group as its own member",
    "$.groups[0].members[0]",
    (s) => (s.groups[0].members[0] = "voyage"),
    "unknown_reference",
  ],
  ["custom group paint", "$.groups[0].fill", (s) => (s.groups[0].fill = "ink"), "unknown_field"],
  ["edge shadowing a group", "$.edges[1].id", (s) => (s.edges[1].id = "voyage"), "duplicate_id"],
  [
    "missing edge source",
    "$.edges[1].from",
    (s) => (s.edges[1].from = "shore"),
    "unknown_reference",
  ],
  [
    "missing edge destination",
    "$.edges[1].to",
    (s) => (s.edges[1].to = "shore"),
    "unknown_reference",
  ],
  ["unknown connector kind", "$.edges[0].kind", (s) => (s.edges[0].kind = "peering")],
  ["empty edge label", "$.edges[1].label", (s) => (s.edges[1].label = "")],
  ["custom edge paint", "$.edges[0].color", (s) => (s.edges[0].color = "amber"), "unknown_field"],
  ["missing focal target", "$.focal[0]", (s) => (s.focal = ["shore"]), "unknown_reference"],
  ["three explicit focal IDs", "$.focal", (s) => (s.focal = ["odysseus", "hermes", "ledger"])],
  ["third focal via role", "$.focal", (s) => (s.focal = ["hermes", "ledger"]), "focal_count"],
  [
    "missing callout target",
    "$.callouts[0].target",
    (s) => (s.callouts = [{ target: "shore", text: "Sail" }]),
    "unknown_reference",
  ],
  ["empty callout", "$.callouts[0].text", (s) => (s.callouts = [{ target: "ledger", text: "" }])],
  [
    "unknown callout side",
    "$.callouts[0].side",
    (s) => (s.callouts = [{ target: "ledger", text: "Sail", side: "top" }]),
  ],
  [
    "manual callout placement",
    "$.callouts[0].at",
    (s) => (s.callouts = [{ target: "ledger", text: "Sail", at: [0, 0] }]),
    "unknown_field",
  ],
  ["underscore in edge ID", "$.edges[0].id", (s) => (s.edges[0].id = "bad_id")],
]);

refusals("flowchart", [
  ["state marker as a flow shape", "$.nodes[0].shape", (s) => (s.nodes[0].shape = "initial")],
  ["oversized merge marker", "$.nodes[4].size", (s) => (s.nodes[4].size[0] = 12), "marker_size"],
  [
    "unlabelled decision exit",
    "$.edges[2].label",
    (s) => delete s.edges[2].label,
    "decision_label",
  ],
  [
    "dependency rank on a decision",
    "$.nodes[1].rank",
    (s) => (s.nodes[1].rank = 1),
    "unknown_field",
  ],
]);

refusals("state-machine", [
  ["decision as a state", "$.nodes[1].shape", (s) => (s.nodes[1].shape = "decision")],
  ["tall initial marker", "$.nodes[0].size", (s) => (s.nodes[0].size[1] = 16), "marker_size"],
  ["narrow final marker", "$.nodes[4].size", (s) => (s.nodes[4].size[0] = 12), "marker_size"],
  ["transition into initial", "$.nodes[0]", (s) => (s.edges[1].to = "initial"), "initial_incoming"],
  ["transition from final", "$.nodes[4]", (s) => (s.edges[3].from = "final"), "final_outgoing"],
]);

refusals("tree", [
  ["leftward hierarchy", "$.direction", (s) => (s.direction = "left")],
  ["false hierarchy flag", "$.hierarchy", (s) => (s.hierarchy = false)],
  ["shared child", "$.nodes[3]", (s) => (s.edges[3].to = "raft"), "tree_parent"],
  ["child above parent", "$.edges[2]", (s) => (s.nodes[3].at[1] = 128), "tree_direction"],
]);

refusals("dependency", [
  ["negative rank", "$.nodes[1].rank", (s) => (s.nodes[1].rank = -1)],
  ["fractional rank", "$.nodes[2].rank", (s) => (s.nodes[2].rank = 0.5)],
  ["rank beyond limit", "$.nodes[3].rank", (s) => (s.nodes[3].rank = 1025)],
  ["non-boolean cycle flag", "$.edges[0].cycle", (s) => (s.edges[0].cycle = "yes")],
  ["unmarked upward edge", "$.edges[0]", (s) => (s.edges[0].cycle = false), "dependency_rank"],
  ["unlabelled cycle", "$.edges[0].label", (s) => delete s.edges[0].label, "cycle_label"],
  ["off-grid dependency", "$.nodes[1].at[0]", (s) => (s.nodes[1].at[0] = 133), "grid"],
]);

refusals("architecture-containment", [
  [
    "node straddling a scope",
    "$.nodes[3]",
    (s) => (s.nodes[3].at = [64, 224]),
    "containment",
    "A node cannot straddle a scope boundary",
  ],
  [
    "missing node kind",
    "$.nodes[0].kind",
    (s) => delete s.nodes[0].kind,
    "containment",
    "Containment nodes require compute, endpoint or managed kind",
  ],
  [
    "missing endpoint target",
    "$.nodes[1].target",
    (s) => delete s.nodes[1].target,
    "containment",
    "An endpoint must target an existing managed node",
  ],
  [
    "target on compute",
    "$.nodes[0].target",
    (s) => (s.nodes[0].target = "ledger"),
    "containment",
    "Only endpoint nodes have a managed target",
  ],
  [
    "peering from admin",
    "$.edges[2]",
    (s) => (s.edges[2].from = "homecoming"),
    "containment",
    "Peering joins two distinct declared traffic scopes",
  ],
  [
    "traffic heading collision",
    "$.nodes[2]",
    (s) => (s.nodes[2].at[1] = 92),
    "containment",
    "Leave readable clearance below the traffic scope heading",
  ],
  [
    "self peering",
    "$.edges[2]",
    (s) => (s.edges[2].to = "voyage-traffic"),
    "containment",
    "Peering joins two distinct declared traffic scopes",
  ],
  ["non-boolean peering", "$.edges[2].peering", (s) => (s.edges[2].peering = "yes")],
  ["empty scope list", "$.containment.scopes", (s) => (s.containment.scopes = [])],
  [
    "unknown scope kind",
    "$.containment.scopes[0].kind",
    (s) => (s.containment.scopes[0].kind = "region"),
  ],
  [
    "off-grid scope",
    "$.containment.scopes[0]",
    (s) => (s.containment.scopes[0].size[1] = 404.5),
    "containment",
    "Scope bounds must align to the 4px structural grid",
  ],
  [
    "zero scope width",
    "$.containment.scopes[2].size[0]",
    (s) => (s.containment.scopes[2].size[0] = 0),
  ],
  [
    "oversized heading",
    "$.containment.scopes[1]",
    (s) => (s.containment.scopes[1].label = "W".repeat(130)),
    "containment",
    "Scope heading cannot fit at the 9px floor",
  ],
  [
    "missing enclosing parent",
    "$.containment.scopes[1].parent",
    (s) => delete s.containment.scopes[1].parent,
    "containment",
    "Name the innermost geometrically enclosing scope; only outer scopes may omit parent",
  ],
  [
    "misaligned traffic siblings",
    "$.containment.scopes",
    (s) => (s.containment.scopes[2].at[1] = 84),
    "containment",
    "Traffic siblings in 'homecoming' must share one y axis",
  ],
  ["uppercase scope ID", "$.containment.scopes[2].id", (s) => (s.containment.scopes[2].id = "Bad")],
  [
    "manual scope style",
    "$.containment.scopes[1].style",
    (s) => (s.containment.scopes[1].style = "dashed"),
    "unknown_field",
  ],
  ["manual padding", "$.containment.padding", (s) => (s.containment.padding = 4), "unknown_field"],
  ["unknown service kind", "$.nodes[1].kind", (s) => (s.nodes[1].kind = "proxy")],
  [
    "wrong traffic parent",
    "$.nodes[2].parent",
    (s) => (s.nodes[2].parent = "voyage-traffic"),
    "containment",
    "Name the innermost enclosing scope for every containment node",
  ],
]);

refusals("er", [
  ["wrong frame width", "$.layouts.narrow.width", (s) => (s.layouts.narrow.width = 321)],
  ["zero frame height", "$.layouts.narrow.height", (s) => (s.layouts.narrow.height = 0)],
  ["excessive frame height", "$.layouts.narrow.height", (s) => (s.layouts.narrow.height = 16385)],
  [
    "negative placement",
    "$.layouts.narrow.nodes[0].at[0]",
    (s) => (s.layouts.narrow.nodes[0].at[0] = -4),
  ],
  [
    "zero placement width",
    "$.layouts.narrow.nodes[1].size[0]",
    (s) => (s.layouts.narrow.nodes[1].size[0] = 0),
  ],
  [
    "label override",
    "$.layouts.narrow.nodes[1].label",
    (s) => (s.layouts.narrow.nodes[1].label = "Raft"),
    "unknown_field",
  ],
  [
    "off-grid placement",
    "$.layouts.narrow.nodes[0]",
    (s) => (s.layouts.narrow.nodes[0].at[1] = 65),
    "layout",
    "Authored structural geometry must align to the 4px grid",
  ],
  [
    "right overflow",
    "$.layouts.narrow.nodes[0]",
    (s) => (s.layouts.narrow.nodes[0].at[0] = 108),
    "layout",
    "Authored node exceeds the narrow frame",
  ],
  [
    "bottom overflow",
    "$.layouts.narrow.nodes[1]",
    (s) => (s.layouts.narrow.nodes[1].at[1] = 476),
    "layout",
    "Authored node exceeds the narrow frame",
  ],
  [
    "overlapping placements",
    "$.layouts.narrow.nodes[1]",
    (s) => (s.layouts.narrow.nodes[1].at[1] = 172),
    "layout",
    "Authored narrow nodes overlap",
  ],
  [
    "omitted placement",
    "$.layouts.narrow.nodes",
    (s) => (s.layouts.narrow.nodes = s.layouts.narrow.nodes.slice(1)),
    "layout",
    "Missing authored placement for 'voyage'",
  ],
  ["unknown layout", "$.layouts.wide", (s) => (s.layouts.wide = {}), "unknown_field"],
  ["empty field name", "$.nodes[0].fields[1].name", (s) => (s.nodes[0].fields[1].name = "")],
  ["unknown key kind", "$.nodes[1].fields[1].key", (s) => (s.nodes[1].fields[1].key = "UK")],
  ["empty field type", "$.nodes[1].fields[2].type", (s) => (s.nodes[1].fields[2].type = "")],
  [
    "unknown field attribute",
    "$.nodes[1].fields[0].nullable",
    (s) => (s.nodes[1].fields[0].nullable = true),
    "unknown_field",
  ],
  [
    "bad source multiplicity",
    "$.edges[0].fromCardinality",
    (s) => (s.edges[0].fromCardinality = "many"),
  ],
  [
    "bad target multiplicity",
    "$.edges[0].toCardinality",
    (s) => (s.edges[0].toCardinality = "0..*"),
  ],
  [
    "missing source multiplicity",
    "$.edges[0]",
    (s) => {
      delete s.layouts;
      delete s.edges[0].fromCardinality;
    },
    "cardinality_pair",
  ],
  [
    "missing target multiplicity",
    "$.edges[0]",
    (s) => {
      delete s.layouts;
      delete s.edges[0].toCardinality;
    },
    "cardinality_pair",
  ],
]);

const fragment = (changes: object) => ({ kind: "loop", from: 0, to: 2, guard: "Sail", ...changes });

refusals("sequence", [
  [
    "message ID shadowing a participant",
    "$.axis.messages[0].id",
    (s) => (s.axis.messages[0].id = "zeus"),
    "axis",
    "Duplicate message id",
  ],
  [
    "repeated message ID",
    "$.axis.messages[1].id",
    (s) => (s.axis.messages[1].id = "release"),
    "axis",
    "Duplicate message id",
  ],
  [
    "unknown sender",
    "$.axis.messages[1].from",
    (s) => (s.axis.messages[1].from = "shore"),
    "axis",
    "Unknown node 'shore'",
  ],
  [
    "unknown recipient",
    "$.axis.messages[3].to",
    (s) => (s.axis.messages[3].to = "shore"),
    "axis",
    "Unknown node 'shore'",
  ],
  ["empty message label", "$.axis.messages[2].label", (s) => (s.axis.messages[2].label = "")],
  ["unknown message kind", "$.axis.messages[4].kind", (s) => (s.axis.messages[4].kind = "reply")],
  ["non-boolean emphasis", "$.axis.messages[0].focal", (s) => (s.axis.messages[0].focal = 1)],
  ["empty note", "$.axis.messages[5].note", (s) => (s.axis.messages[5].note = "")],
  [
    "inline message styling",
    "$.axis.messages[1].style",
    (s) => (s.axis.messages[1].style = "dashed"),
    "unknown_field",
  ],
  [
    "third focal across participants and messages",
    "$.axis.messages",
    (s) => (s.focal = ["zeus", "hermes"]),
    "axis",
    "At most two focal messages are allowed",
  ],
  [
    "unsupported operator",
    "$.axis.fragments[0].kind",
    (s) => (s.axis.fragments = [fragment({ kind: "par" })]),
  ],
  [
    "negative range start",
    "$.axis.fragments[0].from",
    (s) => (s.axis.fragments = [fragment({ from: -1 })]),
  ],
  [
    "fractional range end",
    "$.axis.fragments[0].to",
    (s) => (s.axis.fragments = [fragment({ to: 1.5 })]),
  ],
  [
    "empty guard",
    "$.axis.fragments[0].guard",
    (s) => (s.axis.fragments = [fragment({ guard: "" })]),
  ],
  [
    "reversed range",
    "$.axis.fragments[0]",
    (s) => (s.axis.fragments = [fragment({ from: 3 })]),
    "axis",
    "Fragment range must name existing messages in order",
  ],
  [
    "index past last message",
    "$.axis.fragments[0]",
    (s) => (s.axis.fragments = [fragment({ to: 6 })]),
    "axis",
    "Fragment range must name existing messages in order",
  ],
  [
    "empty first region",
    "$.axis.fragments[0]",
    (s) => (s.axis.fragments = [fragment({ kind: "alt", elseAt: 0 })]),
    "axis",
    "An alt needs exactly two nonempty regions divided by elseAt",
  ],
  [
    "empty second region",
    "$.axis.fragments[0]",
    (s) => (s.axis.fragments = [fragment({ kind: "alt", elseAt: 3 })]),
    "axis",
    "An alt needs exactly two nonempty regions divided by elseAt",
  ],
  [
    "else guard outside alt",
    "$.axis.fragments[0]",
    (s) => (s.axis.fragments = [fragment({ elseGuard: "Sail" })]),
    "axis",
    "Only alt fragments have an else region",
  ],
  [
    "partially overlapping fragments",
    "$.axis.fragments[1]",
    (s) => (s.axis.fragments = [fragment({}), fragment({ from: 2, to: 4 })]),
    "axis",
    "Fragment ranges cannot partially overlap",
  ],
]);

refusals("swimlane", [
  ["no lanes", "$.axis.lanes", (s) => (s.axis.lanes = [])],
  ["empty lane label", "$.axis.lanes[1].label", (s) => (s.axis.lanes[1].label = "")],
  [
    "duplicate lane",
    "$.axis.lanes[2]",
    (s) => (s.axis.lanes = s.axis.lanes.concat(s.axis.lanes[0])),
    "axis",
    "Duplicate lane id",
  ],
  [
    "undeclared lane",
    "$.axis.steps[1].lane",
    (s) => (s.axis.steps[1].lane = "shore"),
    "axis",
    "Unknown lane",
  ],
  [
    "two owners",
    "$.axis.steps[3].node",
    (s) => (s.axis.steps = s.axis.steps.concat({ node: "tools", lane: "odysseus" })),
    "axis",
    "A step has exactly one lane owner",
  ],
  [
    "unowned node",
    "$.axis.steps",
    (s) => (s.axis.steps = s.axis.steps.slice(1)),
    "axis",
    "Missing lane ownership for 'tools'",
  ],
  [
    "extra owner field",
    "$.axis.steps[2].owner",
    (s) => (s.axis.steps[2].owner = "odysseus"),
    "unknown_field",
  ],
]);

refusals("timeline", [
  ["empty event list", "$.axis.events", (s) => (s.axis.events = [])],
  ["non-leap February 29", "$.axis.events[0].date", (s) => (s.axis.events[0].date = "2026-02-29")],
  [
    "out-of-order event",
    "$.axis.events[1].date",
    (s) => (s.axis.events[1].date = "2026-07-11"),
    "axis",
    "Timeline dates must be ordered",
  ],
  [
    "repeated event node",
    "$.axis.events[2].node",
    (s) => (s.axis.events[2].node = "scheria"),
    "axis",
    "Repeated event node",
  ],
  [
    "unknown event node",
    "$.axis.events[1].node",
    (s) => (s.axis.events[1].node = "shore"),
    "axis",
    "Unknown node 'shore'",
  ],
]);

refusals("gantt", [
  ["empty task list", "$.axis.tasks", (s) => (s.axis.tasks = [])],
  [
    "repeated task node",
    "$.axis.tasks[1].node",
    (s) => (s.axis.tasks[1].node = "timber"),
    "axis",
    "Repeated task node",
  ],
  [
    "undeclared phase",
    "$.axis.tasks[0].phase",
    (s) => (s.axis.tasks[0].phase = "shore"),
    "axis",
    "Unknown phase",
  ],
  [
    "interrupted phase",
    "$.axis.tasks[2].phase",
    (s) => delete s.axis.tasks[1].phase,
    "axis",
    "Phase rows must form a contiguous group",
  ],
  [
    "duplicate phase",
    "$.axis.phases[1]",
    (s) => (s.axis.phases = s.axis.phases.concat(s.axis.phases[0])),
    "axis",
    "Duplicate phase id",
  ],
  ["impossible marker date", "$.axis.marker", (s) => (s.axis.marker = "2026-07-32")],
  [
    "end before start",
    "$.axis.tasks[0].end",
    (s) => (s.axis.tasks[0].start = "2026-07-12"),
    "axis",
    "Task end precedes start",
  ],
  [
    "dependency arrow",
    "$.edges",
    (s) => (s.edges = [{ from: "timber", to: "build" }]),
    "axis",
    "Gantt dependency arrows are outside the v1 grammar",
  ],
]);

refusals("positional/quadrant", [
  [
    "x below minimum",
    "$.positional.quadrant.points[0].x",
    (s) => (s.positional.quadrant.points[0].x = -1.01),
  ],
  [
    "x above maximum",
    "$.positional.quadrant.points[1].x",
    (s) => (s.positional.quadrant.points[1].x = 1.01),
  ],
  [
    "y below minimum",
    "$.positional.quadrant.points[2].y",
    (s) => (s.positional.quadrant.points[2].y = -1.01),
  ],
  [
    "y above maximum",
    "$.positional.quadrant.points[3].y",
    (s) => (s.positional.quadrant.points[3].y = 1.01),
  ],
  [
    "point on vertical axis",
    "$.positional.quadrant.points[0]",
    (s) => (s.positional.quadrant.points[0].x = 0),
    "positional",
    "An item cannot lie ambiguously on an axis",
  ],
  [
    "point on horizontal axis",
    "$.positional.quadrant.points[1]",
    (s) => (s.positional.quadrant.points[1].y = 0),
    "positional",
    "An item cannot lie ambiguously on an axis",
  ],
  [
    "punctuated x tip",
    "$.positional.quadrant.xAxis.negative",
    (s) => (s.positional.quadrant.xAxis.negative = "More-effort!"),
    "positional",
    "Axis tips use one word without arrow glyphs or parentheticals",
  ],
  [
    "underscore in y tip",
    "$.positional.quadrant.yAxis.positive",
    (s) => (s.positional.quadrant.yAxis.positive = "High_value"),
    "positional",
    "Axis tips use one word without arrow glyphs or parentheticals",
  ],
  [
    "missing point",
    "$.positional.quadrant.points",
    (s) => (s.positional.quadrant.points = s.positional.quadrant.points.slice(1)),
    "positional",
    "Missing semantic node 'sail'",
  ],
  [
    "stack data on quadrant",
    "$.positional.stack",
    (s) => (s.positional.stack = {}),
    "positional",
    "'stack' does not belong to quadrant",
  ],
]);

refusals("positional/layer-stack", [
  [
    "sideways layers",
    "$.positional.stack.direction",
    (s) => (s.positional.stack.direction = "right"),
  ],
  [
    "empty direction label",
    "$.positional.stack.directionLabel",
    (s) => (s.positional.stack.directionLabel = ""),
  ],
  [
    "incomplete layer order",
    "$.positional.stack.order",
    (s) => (s.positional.stack.order = ["plan", "crew", "raft"]),
    "positional",
    "Missing semantic node 'purpose'",
  ],
  [
    "manual layer gap",
    "$.positional.stack.gap",
    (s) => (s.positional.stack.gap = 4),
    "unknown_field",
  ],
]);

refusals("positional/pyramid", [
  [
    "zero value",
    "$.positional.pyramid.layers[0].value",
    (s) => (s.positional.pyramid.layers[0].value = 0),
  ],
  [
    "empty annotation",
    "$.positional.pyramid.layers[1].annotation",
    (s) => (s.positional.pyramid.layers[1].annotation = ""),
  ],
  [
    "partly quantified layers",
    "$.positional.pyramid.layers",
    (s) => (s.positional.pyramid.layers[0].value = 1),
    "positional",
    "Quantitative layers must all supply a value",
  ],
  [
    "decreasing pyramid",
    "$.positional.pyramid.layers[1].value",
    (s) =>
      (s.positional.pyramid.layers = s.positional.pyramid.layers.map((l: object, i: number) => ({
        ...l,
        value: [2, 1, 3, 4][i],
      }))),
    "positional",
    "Values must follow the selected narrowing orientation",
  ],
]);

refusals("positional/funnel", [
  [
    "increasing funnel",
    "$.positional.pyramid.layers[2].value",
    (s) => (s.positional.pyramid.layers[2].value = 90),
    "positional",
    "Values must follow the selected narrowing orientation",
  ],
  [
    "omitted layer",
    "$.positional.pyramid.layers",
    (s) => (s.positional.pyramid.layers = s.positional.pyramid.layers.slice(1)),
    "positional",
    "Missing semantic node 'signals'",
  ],
]);

refusals("positional/loop", [
  ["numeric hub prefix", "$.positional.loop.hub", (s) => (s.positional.loop.hub = "1-hub")],
  [
    "uppercase station ID",
    "$.positional.loop.stations[0]",
    (s) => (s.positional.loop.stations[0] = "CAPTURE"),
  ],
  [
    "hub repeated as station",
    "$.positional.loop",
    (s) => (s.positional.loop.stations = s.positional.loop.stations.concat("memory")),
    "positional",
    "Unknown or duplicate semantic node 'memory'",
  ],
  [
    "spoke pointing to hub",
    "$.positional.loop.spokeLabels[0].station",
    (s) => (s.positional.loop.spokeLabels[0].station = "memory"),
    "positional",
    "Spoke labels reference a station",
  ],
  [
    "empty spoke label",
    "$.positional.loop.spokeLabels[1].text",
    (s) => (s.positional.loop.spokeLabels[1].text = ""),
  ],
  [
    "manual spoke position",
    "$.positional.loop.spokeLabels[0].side",
    (s) => (s.positional.loop.spokeLabels[0].side = "left"),
    "unknown_field",
  ],
  [
    "two focal stations",
    "$.focal",
    (s) => (s.focal = ["read", "act"]),
    "positional",
    "A loop has at most one focal station",
  ],
]);

refusals("positional/flywheel", [
  [
    "missing station",
    "$.positional.loop",
    (s) => (s.positional.loop.stations = s.positional.loop.stations.slice(1)),
    "positional",
    "Missing semantic node 'notice'",
  ],
  [
    "unknown station",
    "$.positional.loop",
    (s) => (s.positional.loop.stations = s.positional.loop.stations.concat("shore")),
    "positional",
    "Unknown or duplicate semantic node 'shore'",
  ],
  [
    "manual radius",
    "$.positional.loop.radius",
    (s) => (s.positional.loop.radius = 40),
    "unknown_field",
  ],
]);

refusals("positional/venn", [
  [
    "zero set weight",
    "$.positional.venn.sets[0].weight",
    (s) => (s.positional.venn.sets[0].weight = 0),
  ],
  [
    "set label override",
    "$.positional.venn.sets[1].label",
    (s) => (s.positional.venn.sets[1].label = "Sail"),
    "unknown_field",
  ],
  [
    "duplicate set",
    "$.positional.venn.sets",
    (s) => (s.positional.venn.sets = s.positional.venn.sets.concat({ node: "raft" })),
    "positional",
    "Unknown or duplicate semantic node 'raft'",
  ],
  [
    "one-set intersection",
    "$.positional.venn.intersections[0].members",
    (s) => (s.positional.venn.intersections[0].members = ["raft"]),
  ],
  [
    "four-set intersection",
    "$.positional.venn.intersections[0].members",
    (s) => (s.positional.venn.intersections[0].members = ["raft", "crew", "route", "shore"]),
  ],
  [
    "duplicate intersection member",
    "$.positional.venn.intersections[0].members",
    (s) => (s.positional.venn.intersections[0].members = ["raft", "raft"]),
    "positional",
    "Intersection members must be distinct declared sets",
  ],
  [
    "unknown intersection member",
    "$.positional.venn.intersections[0].members",
    (s) => (s.positional.venn.intersections[0].members = ["raft", "shore"]),
    "positional",
    "Intersection members must be distinct declared sets",
  ],
  [
    "empty intersection label",
    "$.positional.venn.intersections[0].label",
    (s) => (s.positional.venn.intersections[0].label = ""),
  ],
  [
    "non-boolean focal flag",
    "$.positional.venn.intersections[0].focal",
    (s) => (s.positional.venn.intersections[0].focal = "yes"),
  ],
  [
    "two focal regions",
    "$.positional.venn.intersections",
    (s) =>
      (s.positional.venn.intersections = s.positional.venn.intersections.concat({
        members: ["raft", "crew"],
        label: "Sail",
        focal: true,
      })),
    "positional",
    "Use at most one focal intersection",
  ],
]);
