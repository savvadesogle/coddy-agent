import type { BackgroundTask } from "./types";
import {
  agentTaskName,
  agentTranscriptSessionId,
  isAgentTask,
  taskTitle,
} from "./taskStatus";

/**
 * The activity replay: a session's subagent runs replayed as a small hive.
 *
 * The video this ports showed a coordinator hexagon in the middle, one
 * hexagon per work group around it, a bee per subagent, and a message dot
 * flying along the arc between them while a scrubber walked the event list.
 * Coddy has no groups or coordinator identity of its own, so the replay is
 * built from what a session already records:
 *
 * - the coordinator is the session that owns the background tasks,
 * - a group is a subagent definition name (`explore`, `drafter`, ...),
 * - a bee is one `kind: "agent"` run, appearing when the run started and
 *   greying out when it finished,
 * - a flight is a message in the child's transcript: a user row flew in
 *   from the coordinator, an assistant row flew back.
 *
 * Everything here is pure: tasks and transcript rows in, a model out. The
 * component only renders the model at a cursor position.
 */

/** One row of `GET /coddy/sessions/{id}/messages`, as the replay reads it. */
export type HiveRawMessage = {
  role?: unknown;
  content?: unknown;
  created_at?: unknown;
  createdAt?: unknown;
};

/** The coordinator node every flight starts from or lands on. */
export const HIVE_ROOT_ID = "__hive_root__";

export type HiveAgent = {
  /** Stable id of the bee: the background task id. */
  id: string;
  taskId: string;
  /** Child session whose transcript the flights come from, if known. */
  sessionId: string | null;
  /** Definition name; also the group the bee belongs to. */
  name: string;
  /** Short label under the bee: the child session's title, else the work. */
  label: string;
  /** The work itself, for the event card and the tooltip. */
  title: string;
  group: string;
  /** Palette slot of this bee, hashed from its task id; drives the hue. */
  colorIndex: number;
  startedAt: number;
  finishedAt: number | null;
  status: string;
  running: boolean;
  /** Blocked on a permission prompt: the run is alive but waiting. */
  waiting: boolean;
};

export type HiveEvent =
  | { id: string; kind: "spawn"; at: number; agentId: string }
  | {
      id: string;
      kind: "message";
      at: number;
      agentId: string;
      fromId: string;
      toId: string;
      /** "in" flew coordinator to agent, "out" flew back. */
      direction: "in" | "out";
      text: string;
    }
  | {
      id: string;
      kind: "complete";
      at: number;
      agentId: string;
      status: string;
    };

export type HiveModel = {
  agents: HiveAgent[];
  /** Group names in first-appearance order. */
  groups: string[];
  events: HiveEvent[];
  startMs: number;
  endMs: number;
};

function parseMs(iso: string | undefined): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The first readable line of a transcript row, clipped for the event card. */
function messageText(content: unknown): string {
  const raw = asText(content);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
    }
  }
  return "";
}

/**
 * A child session's title starts with its role (`agent general: Fix the
 * header`). The bee's label is the work after that prefix, so the bee reads
 * by what it is doing rather than by the definition it already names above.
 */
function stripAgentPrefix(title: string, name: string): string {
  const raw = (title || "").trim();
  const prefix = `agent ${name}:`;
  if (raw.toLowerCase().startsWith(prefix.toLowerCase())) {
    return raw.slice(prefix.length).trim();
  }
  const generic = /^agent\s+[^:\s][^:]*:\s*/i.exec(raw);
  return generic ? raw.slice(generic[0].length).trim() : raw;
}

const KIND_RANK: Record<HiveEvent["kind"], number> = {
  spawn: 0,
  message: 1,
  complete: 2,
};

/**
 * Builds the replay from a session's background tasks and the transcripts of
 * their child sessions. Shell commands, preview servers and system runs (the
 * goal supervisor's own children, left out of every count the panel shows)
 * are not bees. A run whose start cannot be dated cannot be placed on the
 * timeline and is left out rather than guessed at.
 */
export function buildHiveModel(
  tasks: readonly BackgroundTask[],
  messagesByTask: Readonly<
    Record<string, readonly HiveRawMessage[] | undefined>
  >,
  titlesByTask: Readonly<Record<string, string | undefined>> = {},
): HiveModel {
  const agents: HiveAgent[] = [];
  const groups: string[] = [];
  const groupIndex = new Map<string, number>();

  const runs = tasks
    .filter((task) => isAgentTask(task) && !task.agent?.system)
    .map((task) => ({ task, startedAt: parseMs(task.started_at) }))
    .filter(
      (row): row is { task: BackgroundTask; startedAt: number } =>
        row.startedAt !== null,
    )
    .sort(
      (a, b) => a.startedAt - b.startedAt || a.task.id.localeCompare(b.task.id),
    );

  for (const { task, startedAt } of runs) {
    const name = agentTaskName(task) || taskTitle(task);
    if (!groupIndex.has(name)) {
      groupIndex.set(name, groups.length);
      groups.push(name);
    }
    // Each bee carries its own hue (hashed from its stable task id), the way
    // the video colours bees individually rather than by their group.
    let colorIndex = 0;
    for (let i = 0; i < task.id.length; i++) {
      colorIndex = (colorIndex * 31 + task.id.charCodeAt(i)) >>> 0;
    }
    colorIndex %= 8;
    const childTitle = (titlesByTask[task.id] || "").trim();
    agents.push({
      id: task.id,
      taskId: task.id,
      sessionId: agentTranscriptSessionId(task),
      name,
      label: stripAgentPrefix(childTitle, name) || taskTitle(task) || name,
      title: taskTitle(task),
      group: name,
      colorIndex,
      startedAt,
      finishedAt: task.running ? null : parseMs(task.finished_at),
      status: task.status,
      running: task.running,
      waiting: task.running && !!task.pending_permission,
    });
  }

  // Bees in one cell whose titles share a long prefix ("Review logic and
  // lifecycle...", "Review assets...") would all clip to the same label;
  // suffix the repeats inside their group so each bee stays distinguishable.
  const labelCounts = new Map<string, number>();
  for (const agent of agents) {
    const key = `${agent.group}\0${agent.label.slice(0, 16)}`;
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const labelSeen = new Map<string, number>();
  for (const agent of agents) {
    const key = `${agent.group}\0${agent.label.slice(0, 16)}`;
    if ((labelCounts.get(key) ?? 0) > 1) {
      const seen = (labelSeen.get(key) ?? 0) + 1;
      labelSeen.set(key, seen);
      if (seen > 1) {
        agent.label = `${agent.label.slice(0, 10).trimEnd()}·${seen}`;
      }
    }
  }

  const order = new Map(agents.map((agent, i) => [agent.id, i]));
  const events: HiveEvent[] = [];
  for (const agent of agents) {
    events.push({
      id: `spawn:${agent.id}:${agent.startedAt}`,
      kind: "spawn",
      at: agent.startedAt,
      agentId: agent.id,
    });
    const rows = messagesByTask[agent.id] ?? [];
    rows.forEach((row, i) => {
      const at = parseMs(asText(row.created_at) || asText(row.createdAt));
      const text = messageText(row.content);
      if (at === null || !text) {
        return;
      }
      const role = asText(row.role).trim().toLowerCase();
      if (role !== "user" && role !== "assistant") {
        return;
      }
      const direction = role === "user" ? "in" : "out";
      events.push({
        id: `message:${agent.id}:${at}:${i}`,
        kind: "message",
        at,
        agentId: agent.id,
        fromId: direction === "in" ? HIVE_ROOT_ID : agent.id,
        toId: direction === "in" ? agent.id : HIVE_ROOT_ID,
        direction,
        text,
      });
    });
    if (agent.finishedAt !== null) {
      events.push({
        id: `complete:${agent.id}:${agent.finishedAt}`,
        kind: "complete",
        at: agent.finishedAt,
        agentId: agent.id,
        status: agent.status,
      });
    }
  }

  events.sort(
    (a, b) =>
      a.at - b.at ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (order.get(a.agentId) ?? 0) - (order.get(b.agentId) ?? 0) ||
      a.id.localeCompare(b.id),
  );

  const firstEvent = events[0];
  const lastEvent = events[events.length - 1];
  const startMs = firstEvent ? firstEvent.at : 0;
  const endMs = lastEvent ? lastEvent.at : startMs;
  return { agents, groups, events, startMs, endMs };
}

/** What the hive shows after the first `upto` events have happened. */
export type HiveSnapshot = {
  visibleIds: ReadonlySet<string>;
  doneIds: ReadonlySet<string>;
  doneByGroup: ReadonlyMap<string, number>;
};

export function hiveSnapshot(model: HiveModel, upto: number): HiveSnapshot {
  const visibleIds = new Set<string>();
  const doneIds = new Set<string>();
  const doneByGroup = new Map<string, number>();
  const groupOf = new Map(model.agents.map((a) => [a.id, a.group]));
  const count = Math.max(0, Math.min(upto, model.events.length));
  for (let i = 0; i < count; i++) {
    const event = model.events[i];
    if (!event) {
      continue;
    }
    if (event.kind === "spawn") {
      visibleIds.add(event.agentId);
    } else if (event.kind === "complete") {
      doneIds.add(event.agentId);
      const group = groupOf.get(event.agentId);
      if (group) {
        doneByGroup.set(group, (doneByGroup.get(group) ?? 0) + 1);
      }
    }
  }
  return { visibleIds, doneIds, doneByGroup };
}

/** Group sizes over the whole replay: the denominators the video shows. */
export function hiveGroupTotals(model: HiveModel): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const agent of model.agents) {
    totals.set(agent.group, (totals.get(agent.group) ?? 0) + 1);
  }
  return totals;
}

/**
 * Even pacing: the whole replay takes about four seconds of wall clock at
 * 1x, so a long history does not crawl and a short one does not flash by.
 */
export function hiveStepMs(totalEvents: number, speed: number): number {
  if (totalEvents <= 0) {
    return 700;
  }
  const ms = Math.round(4200 / totalEvents / Math.max(0.25, speed));
  return Math.min(700, Math.max(90, ms));
}

export type HivePoint = { x: number; y: number };

export type HiveLayout = {
  /** The canvas the layout is drawn in: the viewBox the cells were fitted to. */
  width: number;
  height: number;
  root: HivePoint;
  /** Centre of the whole arrangement; flights bow away from it. */
  center: HivePoint;
  /** Centre of a group's hexagon. */
  groupPos: ReadonlyMap<string, HivePoint>;
  /** Centre of each bee. */
  beePos: ReadonlyMap<string, HivePoint>;
  /** Scale of a bee glyph, shrunk when its hexagon holds several rows. */
  beeScale: ReadonlyMap<string, number>;
  /** Max label characters per bee, from its row width, so labels never meet. */
  beeLabelMax: ReadonlyMap<string, number>;
  /** Circumradius of one cell: the hexagons are `2 * hexRadius` wide. */
  hexRadius: number;
  /** Perimeter of one cell, for the progress stroke around it. */
  hexPerimeter: number;
};

/**
 * One cell of the comb, in layout units. Flat top and bottom edges with the
 * points left and right, exactly as the video draws them, so neighbouring
 * centres sit `sqrt(3) * size` apart and adjacent hexagons share an edge
 * (with a hair of breathing room, the way the source draws its cells).
 */
const HEX_SIZE = 48;
const HEX_GAP_SCALE = 1.035;
const HEX_HALF_HEIGHT = (Math.sqrt(3) / 2) * HEX_SIZE;
const LAYOUT_MARGIN = 14;
/**
 * Smallest viewBox the comb is fitted into. Without a floor a one-group hive
 * fits a ~124-unit box that the panel upscales nearly threefold, blowing the
 * type up with it; the floor keeps the on-screen scale near 1.3x.
 */
const MIN_LAYOUT_WIDTH = 270;
const MIN_LAYOUT_HEIGHT = 235;

/** Axial neighbours of the coordinator, in the order the video fills them. */
const RING_SLOTS: { q: number; r: number }[] = [
  { q: 0, r: -1 },
  { q: 1, r: 0 },
  { q: -1, r: 1 },
  { q: 1, r: -1 },
  { q: 0, r: 1 },
  { q: -1, r: 0 },
];

/** Axial cell centres out to the ring the requested count needs. */
function axialCells(count: number): { q: number; r: number }[] {
  const cells: { q: number; r: number }[] = [{ q: 0, r: 0 }];
  for (let ring = 1; cells.length < count; ring++) {
    if (ring === 1) {
      cells.push(...RING_SLOTS);
      continue;
    }
    const ringCells: { q: number; r: number; angle: number }[] = [];
    for (let q = -ring; q <= ring; q++) {
      for (let r = -ring; r <= ring; r++) {
        if (Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r)) === ring) {
          const x = 1.5 * q;
          const y = Math.sqrt(3) * (r + q / 2);
          ringCells.push({ q, r, angle: Math.atan2(y, x) });
        }
      }
    }
    // Start at the top and walk clockwise, like the first ring.
    ringCells.sort((a, b) => {
      const start = -Math.PI / 2;
      const da = (a.angle - start + Math.PI * 3) % (Math.PI * 2);
      const db = (b.angle - start + Math.PI * 3) % (Math.PI * 2);
      return da - db;
    });
    for (const cell of ringCells) {
      if (cells.length >= count) {
        break;
      }
      cells.push(cell);
    }
  }
  return cells.slice(0, count);
}

function axialToPixel(q: number, r: number): HivePoint {
  return {
    x: HEX_SIZE * 1.5 * q * HEX_GAP_SCALE,
    y: HEX_SIZE * Math.sqrt(3) * (r + q / 2) * HEX_GAP_SCALE,
  };
}

/**
 * Places the coordinator in the middle cell of the comb and one hexagon per
 * group on the axial ring around it, bees in rows inside their hexagon. A
 * pure function of the model, so the picture a scrubber lands on never
 * depends on when a transcript arrived: bees that have not spawned yet are
 * already placed, just not drawn. The whole comb is fitted into a viewBox,
 * so a single group fills the panel instead of huddling in a corner.
 */
export function layoutHive(model: HiveModel): HiveLayout {
  const cells = axialCells(model.groups.length + 1);
  const rawRoot = axialToPixel(cells[0]?.q ?? 0, cells[0]?.r ?? 0);
  const rawGroups = cells.slice(1).map((cell) => axialToPixel(cell.q, cell.r));

  const points = [rawRoot, ...rawGroups];
  const minX = Math.min(...points.map((p) => p.x - HEX_SIZE));
  const maxX = Math.max(...points.map((p) => p.x + HEX_SIZE));
  const minY = Math.min(...points.map((p) => p.y - HEX_HALF_HEIGHT));
  const maxY = Math.max(...points.map((p) => p.y + HEX_HALF_HEIGHT));
  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  const width = Math.max(contentWidth + LAYOUT_MARGIN * 2, MIN_LAYOUT_WIDTH);
  const height = Math.max(contentHeight + LAYOUT_MARGIN * 2, MIN_LAYOUT_HEIGHT);
  const offsetX = (width - contentWidth) / 2 - minX;
  const offsetY = (height - contentHeight) / 2 - minY;
  const shift = (p: HivePoint): HivePoint => ({
    x: p.x + offsetX,
    y: p.y + offsetY,
  });

  const root = shift(rawRoot);
  const groupPos = new Map<string, HivePoint>();
  model.groups.forEach((group, i) => {
    const raw = rawGroups[i];
    if (raw) {
      groupPos.set(group, shift(raw));
    }
  });

  const beePos = new Map<string, HivePoint>();
  const beeScale = new Map<string, number>();
  const beeLabelMax = new Map<string, number>();
  for (const group of model.groups) {
    const centre = groupPos.get(group) ?? root;
    const bees = model.agents.filter((agent) => agent.group === group);
    // Two bees per row at most until the group is large: three abreast makes
    // the labels meet each other (QA截图), whatever the glyph scale.
    const perRow = bees.length <= 1 ? 1 : bees.length <= 4 ? 2 : 3;
    const rows = Math.max(1, Math.ceil(bees.length / perRow));
    // Body is 15.3 units wide, a cell is 96: scale 1.5 lands the bee at
    // ~24% of the cell width, the share the video draws. Multi-row cells
    // shrink the glyph so bodies and labels still fit between the edges.
    const scale =
      rows >= 3 ? 1.0 : rows === 2 ? 1.18 : perRow >= 3 ? 1.3 : 1.48;
    const rowGap = rows >= 3 ? 18 : rows === 2 ? 24 : 0;
    const rowBase = rows >= 3 ? 8 : 10;
    bees.forEach((agent, i) => {
      const row = Math.floor(i / perRow);
      const inRow = Math.min(perRow, bees.length - row * perRow);
      const col = i % perRow;
      const spacing = inRow >= 3 ? 28 : inRow === 2 ? 32 : 0;
      beePos.set(agent.id, {
        x: centre.x + (col - (inRow - 1) / 2) * spacing,
        // The bee row sits in the lower-middle of the cell, under the
        // name/count header, as the video draws it.
        y: centre.y + rowBase + (row - (rows - 1) / 2) * rowGap,
      });
      beeScale.set(agent.id, scale);
      // At the label font (~4.3 units) a character is ~2.6 units wide, so
      // the clip budget stays inside the bee's own column.
      beeLabelMax.set(agent.id, inRow >= 3 ? 8 : inRow === 2 ? 10 : 18);
    });
  }

  return {
    width,
    height,
    root,
    center: { x: width / 2, y: height / 2 },
    groupPos,
    beePos,
    beeScale,
    beeLabelMax,
    hexRadius: HEX_SIZE,
    hexPerimeter: HEX_SIZE * 6,
  };
}

/**
 * The arc a flight travels: a quadratic bowed away from the centre of the
 * comb, so flights to the top group bow up and flights to a bottom group
 * bow down instead of all bending the same way.
 */
export function flightPath(
  from: HivePoint,
  to: HivePoint,
  centre: HivePoint,
): string {
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  // Outward normal: away from the middle of the comb, falling back to the
  // left-hand normal for a flight through the centre.
  let nx = -(dy / dist);
  let ny = dx / dist;
  const awayX = mid.x - centre.x;
  const awayY = mid.y - centre.y;
  if (nx * awayX + ny * awayY < 0) {
    nx = -nx;
    ny = -ny;
  }
  const bow = dist * 0.18;
  const cx = mid.x + nx * bow;
  const cy = mid.y + ny * bow;
  const r = (n: number) => Math.round(n * 100) / 100;
  return `M ${r(from.x)} ${r(from.y)} Q ${r(cx)} ${r(cy)} ${r(to.x)} ${r(to.y)}`;
}
