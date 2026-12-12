import { useEffect, useMemo, useState } from "react";
import { useT } from "../i18n/I18nProvider";
import type { BackgroundTask } from "./types";
import { formatDuration, taskStatusLabel } from "./taskStatus";
import {
  buildHiveModel,
  flightPath,
  hiveGroupTotals,
  hiveSnapshot,
  hiveStepMs,
  layoutHive,
  HIVE_ROOT_ID,
  type HiveAgent,
  type HiveEvent,
  type HivePoint,
  type HiveRawMessage,
} from "./hiveReplay";

/** One child's transcript rows plus its title, as the shell fetched them. */
export type HiveChildData = {
  messages: readonly HiveRawMessage[];
  title?: string;
};

/**
 * The session's subagent runs replayed as a hive: the coordinator in the
 * middle, one hexagon per subagent definition, a bee per run, and a dot
 * flying the arc between them for every message the child exchanged. A
 * scrubber walks the same event list the video player scrubbed, at an even
 * pace by default, so a long history does not crawl and a short one does
 * not flash by.
 */
export function HiveReplayView(props: {
  tasks: readonly BackgroundTask[];
  /** The coordinator's name: the session title the shell knows. */
  rootName?: string | undefined;
  /** Reads one agent run's child transcript; null when it cannot be read. */
  loadHive: (task: BackgroundTask) => Promise<HiveChildData | null>;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useT();
  const agentTasks = useMemo(
    () =>
      props.tasks.filter(
        (task) => task.kind === "agent" && !task.agent?.system,
      ),
    [props.tasks],
  );
  const taskIdsKey = useMemo(
    () => agentTasks.map((task) => task.id).join("\n"),
    [agentTasks],
  );
  const [children, setChildren] = useState<Record<
    string,
    HiveChildData | null
  > | null>(null);

  useEffect(() => {
    let cancelled = false;
    setChildren(null);
    void (async () => {
      const rows = await Promise.all(
        agentTasks.map(async (task) => ({
          id: task.id,
          data: await props.loadHive(task).catch(() => null),
        })),
      );
      if (!cancelled) {
        setChildren(Object.fromEntries(rows.map((row) => [row.id, row.data])));
      }
    })();
    return () => {
      cancelled = true;
    };
    // agentTasks is re-derived from the poll; the key is what a new run adds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskIdsKey]);

  const model = useMemo(() => {
    if (!children) {
      return null;
    }
    const messages: Record<string, readonly HiveRawMessage[] | undefined> = {};
    const titles: Record<string, string | undefined> = {};
    for (const [id, data] of Object.entries(children)) {
      if (data) {
        messages[id] = data.messages;
        titles[id] = data.title;
      }
    }
    return buildHiveModel(props.tasks, messages, titles);
  }, [children, props.tasks]);

  if (!children || !model) {
    return (
      <div className="hive" data-testid="hive-replay">
        <p className="hive-note">{t("tasks.hive.loading")}</p>
      </div>
    );
  }

  if (model.agents.length === 0) {
    return (
      <div className="hive" data-testid="hive-replay">
        <p className="hive-note">{t("tasks.hive.empty")}</p>
      </div>
    );
  }

  return (
    <HiveStage
      model={model}
      rootName={(props.rootName || "").trim() || t("tasks.hive.coordinator")}
      onOpenSession={props.onOpenSession}
    />
  );
}

const SPEEDS = [1, 2, 4] as const;

function HiveStage(props: {
  model: ReturnType<typeof buildHiveModel>;
  rootName: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useT();
  const model = props.model;
  const layout = useMemo(() => layoutHive(model), [model]);
  const totals = useMemo(() => hiveGroupTotals(model), [model]);
  const signature = useMemo(
    () => model.events.map((event) => event.id).join("|"),
    [model],
  );
  const total = model.events.length;
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);

  // A new replay (a run appeared or ended) starts over, and starts playing
  // unless the reader asked the system for no motion.
  useEffect(() => {
    setCursor(0);
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setPlaying(!reduced && total > 0);
    // signature is the replay's identity; total rides along with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  useEffect(() => {
    if (!playing) {
      return;
    }
    if (cursor >= total) {
      setPlaying(false);
      return;
    }
    const handle = window.setTimeout(
      () => {
        setCursor((value) => Math.min(total, value + 1));
      },
      hiveStepMs(total, speed),
    );
    return () => window.clearTimeout(handle);
  }, [playing, cursor, total, speed]);

  const snapshot = hiveSnapshot(model, cursor);
  const current: HiveEvent | undefined =
    cursor > 0 ? model.events[cursor - 1] : undefined;
  const agentById = useMemo(
    () => new Map(model.agents.map((agent) => [agent.id, agent])),
    [model],
  );
  const anyRunning = model.agents.some((agent) => agent.running);
  const atMs = current ? current.at : model.startMs;
  const elapsed = `${formatDuration(Math.max(0, Math.floor((atMs - model.startMs) / 1000)))}`;
  const clock = new Date(atMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const seek = (value: number) => {
    setPlaying(false);
    setCursor(Math.max(0, Math.min(total, Math.round(value))));
  };

  return (
    <div className="hive" data-testid="hive-replay">
      <div className="hive-controls">
        <button
          type="button"
          className="hive-control"
          data-testid="hive-restart"
          aria-label={t("tasks.hive.restart")}
          title={t("tasks.hive.restart")}
          onClick={() => {
            setCursor(0);
            setPlaying(total > 0);
          }}
        >
          ⏮
        </button>
        <button
          type="button"
          className="hive-control"
          data-testid="hive-prev"
          aria-label={t("tasks.hive.prev")}
          title={t("tasks.hive.prev")}
          disabled={cursor <= 0}
          onClick={() => seek(cursor - 1)}
        >
          ◀︎
        </button>
        <button
          type="button"
          className="hive-control"
          data-testid="hive-play"
          aria-label={playing ? t("tasks.hive.pause") : t("tasks.hive.play")}
          title={playing ? t("tasks.hive.pause") : t("tasks.hive.play")}
          aria-pressed={playing}
          onClick={() => {
            if (!playing && cursor >= total) {
              setCursor(0);
            }
            setPlaying((value) => !value);
          }}
        >
          {playing ? "⏸" : "▶"}
        </button>
        <button
          type="button"
          className="hive-control"
          data-testid="hive-next"
          aria-label={t("tasks.hive.next")}
          title={t("tasks.hive.next")}
          disabled={cursor >= total}
          onClick={() => seek(cursor + 1)}
        >
          ▶︎
        </button>
        <input
          className="hive-scrubber"
          data-testid="hive-scrubber"
          type="range"
          min={0}
          max={total}
          step={1}
          value={cursor}
          aria-label={t("tasks.hive.scrub")}
          aria-valuetext={t("tasks.hive.eventOf", {
            current: cursor,
            total,
          })}
          onChange={(event) => seek(Number(event.target.value))}
        />
        <select
          className="hive-speed"
          data-testid="hive-speed"
          aria-label={t("tasks.hive.speed")}
          value={speed}
          onChange={(event) => setSpeed(Number(event.target.value))}
        >
          {SPEEDS.map((value) => (
            <option key={value} value={value}>
              {value}×
            </option>
          ))}
        </select>
      </div>

      <p className="hive-status" data-testid="hive-status">
        <span>
          {t("tasks.hive.eventOf", { current: cursor, total })} · {clock} (+
          {elapsed})
        </span>
        {anyRunning ? (
          <span className="hive-live">
            <span className="hive-live-dot" aria-hidden="true" />
            {t("tasks.hive.live")}
          </span>
        ) : null}
      </p>

      <svg
        className="hive-canvas"
        viewBox={`0 0 ${Math.round(layout.width)} ${Math.round(layout.height)}`}
        role="img"
        aria-label={t("tasks.hive.aria")}
        data-testid="hive-canvas"
      >
        {model.groups.map((group) => {
          const centre = layout.groupPos.get(group) ?? layout.root;
          const done = snapshot.doneByGroup.get(group) ?? 0;
          const size = totals.get(group) ?? 0;
          const started = model.agents.some(
            (agent) =>
              agent.group === group && snapshot.visibleIds.has(agent.id),
          );
          return (
            <g key={group} className="hive-group">
              <polygon
                className={[
                  "hive-hex",
                  done >= size && size > 0 ? "is-done" : "",
                  started ? "is-started" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                points={hexPoints(centre.x, centre.y, layout.hexRadius)}
              />
              {done > 0 && size > 0 ? (
                <polygon
                  className="hive-hex-progress"
                  points={hexPoints(centre.x, centre.y, layout.hexRadius)}
                  strokeDasharray={`${(done / size) * layout.hexPerimeter} ${layout.hexPerimeter}`}
                  strokeDashoffset={-layout.hexRadius * 4}
                />
              ) : null}
              <text
                className="hive-group-name"
                x={centre.x}
                y={centre.y - layout.hexRadius * 0.55}
                textAnchor="middle"
              >
                {wrapTitle(group, 11).map((line, li) => (
                  <tspan key={li} x={centre.x} dy={li === 0 ? 0 : 8.4}>
                    {line}
                  </tspan>
                ))}
              </text>
              <text
                className="hive-group-count"
                x={centre.x}
                y={
                  centre.y -
                  layout.hexRadius *
                    (wrapTitle(group, 11).length > 1 ? 0.16 : 0.3)
                }
                textAnchor="middle"
              >
                {done}/{size}
              </text>
            </g>
          );
        })}

        <polygon
          className="hive-hex hive-hex-root"
          points={hexPoints(layout.root.x, layout.root.y, layout.hexRadius)}
        />
        {snapshot.doneIds.size > 0 && model.agents.length > 0 ? (
          <polygon
            className="hive-hex-progress"
            points={hexPoints(layout.root.x, layout.root.y, layout.hexRadius)}
            strokeDasharray={`${(snapshot.doneIds.size / model.agents.length) * layout.hexPerimeter} ${layout.hexPerimeter}`}
            strokeDashoffset={-layout.hexRadius * 4}
          />
        ) : null}

        <Flight
          event={current}
          rootPos={layout.root}
          beePos={layout.beePos}
          centre={layout.center}
        />

        <g
          className="hive-root hive-bee-c0"
          transform={`translate(${layout.root.x},${layout.root.y})`}
        >
          <g transform="translate(-2,-8) scale(1.45)">
            <BeeGlyph crown />
          </g>
          <text className="hive-root-name" y={13} textAnchor="middle">
            {wrapTitle(props.rootName, 13).map((line, li) => (
              <tspan key={li} x={0} dy={li === 0 ? 0 : 8.4}>
                {line}
              </tspan>
            ))}
          </text>
          <text
            className="hive-root-count"
            y={wrapTitle(props.rootName, 13).length > 1 ? 30 : 23}
            textAnchor="middle"
          >
            {t("tasks.hive.doneOf", {
              done: snapshot.doneIds.size,
              total: model.agents.length,
            })}
          </text>
        </g>

        {model.agents.map((agent) => {
          const pos = layout.beePos.get(agent.id);
          if (!pos || !snapshot.visibleIds.has(agent.id)) {
            return null;
          }
          const done = snapshot.doneIds.has(agent.id);
          return (
            <Bee
              key={agent.id}
              agent={agent}
              pos={pos}
              scale={layout.beeScale.get(agent.id) ?? 1}
              labelMax={layout.beeLabelMax.get(agent.id) ?? 18}
              done={done}
              onOpenSession={props.onOpenSession}
            />
          );
        })}
      </svg>

      <EventCard
        event={current}
        agentById={agentById}
        rootName={props.rootName}
        onOpenSession={props.onOpenSession}
      />

      <ul className="hive-legend" aria-label={t("tasks.hive.legend")}>
        <li>
          <span className="hive-legend-dot is-running" aria-hidden="true" />
          {t("tasks.hive.stateRunning")}
        </li>
        <li>
          <span className="hive-legend-dot is-done" aria-hidden="true" />
          {t("tasks.hive.stateDone")}
        </li>
        <li>
          <span className="hive-legend-dot is-waiting" aria-hidden="true" />
          {t("tasks.hive.stateWaiting")}
        </li>
      </ul>
    </div>
  );
}

/** The arc of the message being delivered, and the dot travelling it. */
function Flight(props: {
  event: HiveEvent | undefined;
  rootPos: HivePoint;
  beePos: ReadonlyMap<string, HivePoint>;
  centre: HivePoint;
}) {
  const event = props.event;
  const [progress, setProgress] = useState(1);
  const isMessage = event?.kind === "message";
  const eventId = isMessage ? event.id : "";

  useEffect(() => {
    if (!eventId) {
      setProgress(1);
      return;
    }
    setProgress(0);
    const startedAt = Date.now();
    const handle = window.setInterval(() => {
      const value = Math.min(1, (Date.now() - startedAt) / 900);
      setProgress(value);
      if (value >= 1) {
        window.clearInterval(handle);
      }
    }, 45);
    return () => window.clearInterval(handle);
  }, [eventId]);

  if (!isMessage) {
    return null;
  }
  const from =
    event.fromId === HIVE_ROOT_ID
      ? props.rootPos
      : props.beePos.get(event.fromId);
  const to =
    event.toId === HIVE_ROOT_ID ? props.rootPos : props.beePos.get(event.toId);
  if (!from || !to) {
    return null;
  }
  const path = flightPath(from, to, props.centre);
  const point = quadraticPoint(
    from,
    controlPoint(from, to, props.centre),
    to,
    ease(progress),
  );
  return (
    <g className="hive-flight" aria-hidden="true">
      <path className="hive-flight-arc" d={path} />
      <circle className="hive-flight-dot" cx={point.x} cy={point.y} r={2.2} />
    </g>
  );
}

function Bee(props: {
  agent: HiveAgent;
  pos: HivePoint;
  scale: number;
  labelMax: number;
  done: boolean;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useT();
  const agent = props.agent;
  const cls = [
    "hive-bee",
    `hive-bee-c${agent.colorIndex % 8}`,
    props.done ? "is-done" : "",
    agent.waiting && !props.done ? "is-waiting" : "",
    agent.sessionId ? "is-openable" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <g
      className={cls}
      data-testid={`hive-bee-${agent.id}`}
      transform={`translate(${props.pos.x},${props.pos.y})`}
      onClick={
        agent.sessionId
          ? () => props.onOpenSession(agent.sessionId as string)
          : undefined
      }
    >
      <title>
        {[
          agent.name,
          agent.title,
          agent.sessionId ? t("tasks.openTranscript") : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </title>
      <g transform={`scale(${props.scale})`}>
        <BeeGlyph />
        {agent.waiting && !props.done ? (
          <circle className="hive-bee-wait" cx={9.2} cy={-6.4} r={1.6} />
        ) : null}
      </g>
      <text
        className="hive-bee-label"
        y={5.4 * props.scale + 4.6}
        textAnchor="middle"
      >
        {clip(agent.label, props.labelMax)}
      </text>
    </g>
  );
}

const BEE_BODY_PATH =
  "M -7.5 0 C -7.5 -3.6 -4.6 -5.4 -0.6 -5.4 C 3.6 -5.4 7 -2.6 7.8 0 C 7 2.6 3.6 5.4 -0.6 5.4 C -4.6 5.4 -7.5 3.6 -7.5 0 Z";

/**
 * One bee at native size: a 15-unit body facing left, two translucent wings
 * on top, two dark stripes on the abdomen, an eye in the head end, and a
 * short stinger. The coordinator's bee wears the crown instead of antennae.
 * Colours come from the `.hive-bee-c*` palette class on an ancestor.
 */
function BeeGlyph({ crown = false }: { crown?: boolean }) {
  return (
    <g className="hive-bee-glyph" aria-hidden="true">
      <ellipse
        className="hive-bee-wing hive-bee-wing-back"
        cx={4.4}
        cy={-4.2}
        rx={3.1}
        ry={1.6}
        transform="rotate(-38 4.4 -4.2)"
      />
      <ellipse
        className="hive-bee-wing"
        cx={1.6}
        cy={-5}
        rx={4.4}
        ry={2.1}
        transform="rotate(-38 1.6 -5)"
      />
      {crown ? (
        <>
          <path
            className="hive-bee-crown"
            d="M -7.2 -4.2 L -6.1 -9.6 L -4.5 -5.1 L -3.1 -9.2 L -1.8 -4.9 L -0.5 -8.6 L 0.4 -4.3 C -1.9 -3.3 -5.4 -3.3 -7.2 -4.2 Z"
          />
          <circle className="hive-bee-crown-tip" cx={-6.1} cy={-9.8} r={0.95} />
          <circle className="hive-bee-crown-tip" cx={-3.1} cy={-9.4} r={0.95} />
          <circle className="hive-bee-crown-tip" cx={-0.5} cy={-8.8} r={0.95} />
        </>
      ) : (
        <>
          <path
            className="hive-bee-antenna"
            d="M -6.2 -3.8 Q -7.6 -6.2 -8.6 -7.4"
          />
          <circle
            className="hive-bee-antenna-tip"
            cx={-8.7}
            cy={-7.6}
            r={0.75}
          />
          <path
            className="hive-bee-antenna"
            d="M -4.6 -4.6 Q -5.2 -7 -4.4 -8.4"
          />
          <circle
            className="hive-bee-antenna-tip"
            cx={-4.3}
            cy={-8.6}
            r={0.75}
          />
        </>
      )}
      <path
        className="hive-bee-detail"
        d="M 7.4 -0.8 L 10.7 0.35 L 7.4 1.2 Z"
      />
      <path className="hive-bee-body" d={BEE_BODY_PATH} />
      <path
        className="hive-bee-shade"
        d="M -7.2 1.2 C -4.5 4.4 -0.5 5.2 2.2 4.7 C 4.8 4.2 6.9 2.2 7.7 0.2 C 6.7 2.9 4.2 4.9 0.4 5.2 C -3.4 5.5 -6.5 3.9 -7.2 1.2 Z"
      />
      <path
        className="hive-bee-tail"
        d="M 5.2 -3.1 C 6.3 -1.9 7.3 -0.8 7.8 0 C 7.3 0.9 6.3 2.2 5.2 3.1 C 5.6 1.2 5.6 -1.2 5.2 -3.1 Z"
      />
      <path
        className="hive-bee-stripe"
        d="M 0.1 -4.9 C 0.8 -2.2 0.8 2.2 0.1 4.9 L 2.7 4.7 C 3.2 2.1 3.2 -2.1 2.7 -4.7 Z"
      />
      <path
        className="hive-bee-stripe"
        d="M 3.1 -4 C 3.6 -2 3.6 2 3.1 4 L 5.3 3.2 C 5.7 1.3 5.7 -1.3 5.3 -3.2 Z"
      />
      <circle className="hive-bee-eye" cx={-4.7} cy={-0.5} r={1.05} />
      <circle className="hive-bee-eye-hi" cx={-5.05} cy={-0.9} r={0.34} />
    </g>
  );
}

/** What just happened, in words: the line under the hive in the video. */
function EventCard(props: {
  event: HiveEvent | undefined;
  agentById: ReadonlyMap<string, HiveAgent>;
  rootName: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useT();
  const event = props.event;
  if (!event) {
    return <div className="hive-event is-empty" data-testid="hive-event" />;
  }
  const agent = props.agentById.get(event.agentId);
  const nameOf = (id: string) =>
    id === HIVE_ROOT_ID
      ? props.rootName
      : (props.agentById.get(id)?.label ?? id);
  let headline = "";
  let body = "";
  if (event.kind === "spawn") {
    headline = t("tasks.hive.spawned", {
      agent: agent?.label ?? event.agentId,
    });
    body = agent?.title ?? "";
  } else if (event.kind === "complete") {
    headline = t("tasks.hive.completed", {
      agent: agent?.label ?? event.agentId,
      status: taskStatusLabel(event.status as BackgroundTask["status"]),
    });
    body = agent?.title ?? "";
  } else {
    headline = `${nameOf(event.fromId)} → ${nameOf(event.toId)}`;
    body = event.text;
  }
  return (
    <div className="hive-event" data-testid="hive-event">
      <div className="hive-event-head">
        <span className="hive-event-title">{headline}</span>
        {agent?.sessionId ? (
          <button
            type="button"
            className="hive-event-open"
            data-testid="hive-open-transcript"
            onClick={() => props.onOpenSession(agent.sessionId as string)}
          >
            {t("tasks.openTranscript")}
          </button>
        ) : null}
      </div>
      {body ? <p className="hive-event-text">{body}</p> : null}
    </div>
  );
}

function hexPoints(cx: number, cy: number, radius: number): string {
  const points: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (i * Math.PI) / 3;
    const x = Math.round((cx + radius * Math.cos(angle)) * 100) / 100;
    const y = Math.round((cy + radius * Math.sin(angle)) * 100) / 100;
    points.push(`${x},${y}`);
  }
  return points.join(" ");
}

/** SVG text has no ellipsis, so a long label is cut where its cell ends. */
function clip(text: string, max: number): string {
  const value = (text || "").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Wraps a cell title onto at most two centred lines inside the hexagon, the
 * way the reference does, instead of one line spilling past both edges. The
 * second line is ellipsised when the title still does not fit.
 */
function wrapTitle(text: string, perLine: number): string[] {
  const words = (text || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [""];
  }
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= perLine || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
    if (lines.length === 2) {
      break;
    }
  }
  if (lines.length < 2 && current) {
    lines.push(current);
  }
  if (lines.length === 1) {
    return [clip(lines[0] ?? "", perLine * 2)];
  }
  lines[1] = clip(lines[1] ?? "", perLine);
  return lines;
}

function ease(value: number): number {
  return value < 0.5 ? 2 * value * value : 1 - Math.pow(-2 * value + 2, 2) / 2;
}

/** The control point flightPath bows the arc through, recomputed to travel it. */
function controlPoint(
  from: HivePoint,
  to: HivePoint,
  centre: HivePoint,
): HivePoint {
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  let nx = -(dy / dist);
  let ny = dx / dist;
  if (nx * (mid.x - centre.x) + ny * (mid.y - centre.y) < 0) {
    nx = -nx;
    ny = -ny;
  }
  const bow = dist * 0.18;
  return { x: mid.x + nx * bow, y: mid.y + ny * bow };
}

function quadraticPoint(
  from: HivePoint,
  control: HivePoint,
  to: HivePoint,
  at: number,
): HivePoint {
  const u = 1 - at;
  return {
    x: u * u * from.x + 2 * u * at * control.x + at * at * to.x,
    y: u * u * from.y + 2 * u * at * control.y + at * at * to.y,
  };
}
