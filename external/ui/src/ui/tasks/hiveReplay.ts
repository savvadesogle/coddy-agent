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
  /** Index of the group in first-appearance order; drives the bee colour. */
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
    let colorIndex = groupIndex.get(name);
    if (colorIndex === undefined) {
      colorIndex = groups.length;
      groupIndex.set(name, colorIndex);
      groups.push(name);
    }
    const childTitle = (titlesByTask[task.id] || "").trim();
    agents.push({
      id: task.id,
      taskId: task.id,
      sessionId: agentTranscriptSessionId(task),
      name,
      label: childTitle || taskTitle(task) || name,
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
  /** The canvas the layout is drawn in. */
  width: number;
  height: number;
  root: HivePoint;
  /** Centre of a group's hexagon. */
  groupPos: ReadonlyMap<string, HivePoint>;
  /** Centre of each bee. */
  beePos: ReadonlyMap<string, HivePoint>;
  /** Scale of a bee glyph, shrunk when its hexagon holds several rows. */
  beeScale: ReadonlyMap<string, number>;
  hexRadius: number;
};

const ROOT_POS: HivePoint = { x: 50, y: 48 };

/** Where the groups sit around the coordinator, in first-appearance order. */
const GROUP_SLOTS: HivePoint[] = [
  { x: 50, y: 17 },
  { x: 19, y: 69 },
  { x: 81, y: 69 },
  { x: 19, y: 17 },
  { x: 81, y: 17 },
  { x: 50, y: 74 },
];

function groupSlot(index: number): HivePoint {
  const slot = GROUP_SLOTS[index];
  if (slot) {
    return slot;
  }
  // Past the named slots the hexagons fall into a loose grid rather than
  // piling on one point.
  const row = Math.floor((index - GROUP_SLOTS.length) / 3);
  const col = (index - GROUP_SLOTS.length) % 3;
  return { x: 19 + col * 31, y: 17 + row * 26 };
}

/**
 * Places the coordinator in the middle and one hexagon per group around it,
 * bees in rows inside their hexagon. A pure function of the model, so the
 * picture a scrubber lands on never depends on when a transcript arrived:
 * bees that have not spawned yet are already placed, just not drawn.
 */
export function layoutHive(model: HiveModel): HiveLayout {
  const groupPos = new Map<string, HivePoint>();
  model.groups.forEach((group, i) => {
    groupPos.set(group, groupSlot(i));
  });

  const beePos = new Map<string, HivePoint>();
  const beeScale = new Map<string, number>();
  for (const group of model.groups) {
    const centre = groupPos.get(group) ?? ROOT_POS;
    const bees = model.agents.filter((agent) => agent.group === group);
    const perRow = bees.length <= 2 ? bees.length : bees.length <= 4 ? 2 : 3;
    const rows = Math.max(1, Math.ceil(bees.length / perRow));
    const scale = rows >= 3 ? 0.75 : rows === 2 ? 0.9 : 1;
    const rowGap = 8.6 * scale;
    bees.forEach((agent, i) => {
      const row = Math.floor(i / perRow);
      const inRow = Math.min(perRow, bees.length - row * perRow);
      const col = i % perRow;
      const spacing = Math.min(8.4 * scale, 17 / Math.max(1, inRow));
      beePos.set(agent.id, {
        x: centre.x + (col - (inRow - 1) / 2) * spacing,
        y: centre.y + 2.2 + (row - (rows - 1) / 2) * rowGap,
      });
      beeScale.set(agent.id, scale);
    });
  }

  return {
    width: 100,
    height: 100,
    root: ROOT_POS,
    groupPos,
    beePos,
    beeScale,
    hexRadius: 14,
  };
}

/**
 * The arc a flight travels: a quadratic bowed away from the canvas centre,
 * so flights to the top group bow up and flights to a bottom group bow down
 * instead of all bending the same way.
 */
export function flightPath(from: HivePoint, to: HivePoint): string {
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  // Outward normal: away from the middle of the canvas, falling back to the
  // left-hand normal for a flight through the centre.
  let nx = -(dy / dist);
  let ny = dx / dist;
  const awayX = mid.x - 50;
  const awayY = mid.y - 48;
  if (nx * awayX + ny * awayY < 0) {
    nx = -nx;
    ny = -ny;
  }
  const bow = dist * 0.16;
  const cx = mid.x + nx * bow;
  const cy = mid.y + ny * bow;
  const r = (n: number) => Math.round(n * 100) / 100;
  return `M ${r(from.x)} ${r(from.y)} Q ${r(cx)} ${r(cy)} ${r(to.x)} ${r(to.y)}`;
}
