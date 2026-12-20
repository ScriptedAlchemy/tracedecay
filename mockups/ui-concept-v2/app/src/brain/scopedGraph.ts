import { TRACEDECAY_PROJECT_ID, tracedecaySessions, tracedecayMessages, tracedecayObservations } from "../data/tracedecay-pack";
import { type GraphEdge, type GraphNode, type ProjectBody } from "../data/fixtures";
import { sessionTufts, shortSessionLabel } from "../concept/neuronLab/interior";
import { hash, mulberry32 } from "./particles";

export type ScopedNode = GraphNode & {
  isHub: boolean;
  degree: number;
};

export type ScopedGraph = {
  nodes: ScopedNode[];
  edges: GraphEdge[];
  clusters: string[];
  /** typed absences printed in the footer */
  absences: string[];
};

const PALETTE = ["#5ee7ff", "#f0b429", "#9be15d", "#c084fc", "#7dd3fc", "#fbbf24", "#67e8f9"];

const CLUSTER_COLORS: Record<string, string> = {
  sessions: "#5ee7ff",
  messages: "#7dd3fc",
  observations: "#f0b429",
  checkouts: "#9be15d",
  tools: "#fbbf24",
  agents: "#c084fc",
};

function count<T>(rows: T[], key: (r: T) => string | null | undefined) {
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (!k) continue;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function trimLabel(s: string, max = 26) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function tracedecayGraph(project: ProjectBody) {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const absences = ["facts · unavailable", "retrieval anchors · unavailable"];
  const sessions = tracedecaySessions;
  const messages = tracedecayMessages;
  const observations = tracedecayObservations;

  const hub = (id: string, label: string, cluster: string) => {
    nodes.push({ id, label, cluster, color: CLUSTER_COLORS[cluster] });
  };
  const sat = (id: string, label: string, cluster: string, hubId: string) => {
    hub(id, label, cluster);
    edges.push({ a: hubId, b: id });
  };

  hub("h:checkouts", `fixture checkouts · ${project.checkouts.length}`, "checkouts");
  for (const checkout of project.checkouts) {
    sat(`co:${checkout.alias}`, checkout.alias, "checkouts", "h:checkouts");
  }

  if (sessions) {
    hub("h:sessions", `sessions · ${sessions.length}`, "sessions");
    for (const session of sessions) {
      const id = `s:${session.session_id}`;
      sat(id, `${shortSessionLabel(session.session_id)} · ${session.provider ?? "?"}`, "sessions", "h:sessions");
      const checkout = project.checkouts.find(checkout => checkout.path === session.project_path);
      if (checkout) edges.push({ a: id, b: `co:${checkout.alias}` });
    }
  } else {
    absences.push("sessions · unavailable");
  }

  if (messages) {
    hub("h:messages", `messages · ${messages.length}`, "messages");
    const kinds = count(messages, message => message.kind);
    for (const [kind, n] of kinds) {
      sat(`mk:${kind}`, `${kind} · ${n}`, "messages", "h:messages");
    }
    const toolCounts = count(
      messages.flatMap(({ tool_names }) => Array.isArray(tool_names) ? tool_names : tool_names?.split(",") ?? []),
      tool => tool.trim(),
    );
    const toolCalls = kinds.find(([kind]) => kind === "tool_invocation")?.[1] ?? 0;
    hub("h:tools", `tool_calls · ${toolCalls}`, "tools");
    for (const [tool, n] of toolCounts.slice(0, 6)) {
      sat(`tool:${tool}`, `${trimLabel(tool)} · ${n}`, "tools", "h:tools");
    }
    if (toolCalls) edges.push({ a: "mk:tool_invocation", b: "h:tools" });
    if (sessions) edges.push({ a: "h:sessions", b: "h:messages" });
  } else {
    absences.push("messages · unavailable");
  }

  if (observations) {
    hub("h:obs", `observations · ${observations.length}`, "observations");
    for (const [kind, n] of count(observations, observation => observation.kind).slice(0, 12)) {
      sat(`ok:${kind}`, `${kind} · ${n}`, "observations", "h:obs");
    }
    if (sessions) edges.push({ a: "h:sessions", b: "h:obs" });
  } else {
    absences.push("observations · unavailable");
  }

  const providers = sessions && count(sessions, session => session.provider);
  const models = messages && count(messages, message => message.model === "<synthetic>" ? null : message.model);
  if (providers || models) {
    hub("h:agents", providers ? `providers · ${providers.length}` : "models", "agents");
    for (const [provider, n] of providers ?? []) {
      sat(`prov:${provider}`, `${provider} · ${n} sessions`, "agents", "h:agents");
    }
    for (const [model, n] of models?.slice(0, 2) ?? []) {
      sat(`model:${model}`, `${model} · ${n}`, "agents", "h:agents");
      edges.push({ a: "h:messages", b: `model:${model}` });
    }
    if (sessions) edges.push({ a: "h:sessions", b: "h:agents" });
  }

  return { nodes, edges, absences };
}

export function buildScopedGraph(project: ProjectBody): ScopedGraph {
  let nodes: GraphNode[];
  let edges: GraphEdge[];
  let absences: string[] = [];
  if (project.id === TRACEDECAY_PROJECT_ID) {
    const g = tracedecayGraph(project);
    nodes = g.nodes;
    edges = g.edges;
    absences = g.absences;
  } else if (project.branches?.length) {
    nodes = [];
    edges = [];
    const groups = new Map<string, string[]>();
    for (const b of project.branches) {
      const slash = b.indexOf("/");
      const g = slash > 0 ? b.slice(0, slash) : "(root)";
      const arr = groups.get(g) ?? [];
      arr.push(b);
      groups.set(g, arr);
    }
    const top = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 7);
    top.forEach(([name, members], gi) => {
      const color = PALETTE[gi % PALETTE.length];
      const hubId = `grp:${name}`;
      nodes.push({ id: hubId, label: `${name}/ (${members.length})`, cluster: name, color });
      for (const m of members.slice(0, 6)) {
        nodes.push({ id: `br:${m}`, label: m, cluster: name, color });
        edges.push({ a: hubId, b: `br:${m}` });
      }
    });
    absences = ["facts · unavailable", "retrieval anchors · unavailable"];
  } else {
    nodes = [];
    edges = [];
    project.checkouts.forEach((c, ci) => {
      const color = PALETTE[ci % PALETTE.length];
      nodes.push({ id: `co:${c.alias}`, label: c.alias, cluster: c.alias, color });
    });
    for (const t of sessionTufts(project)) {
      const hubId = `co:${t.checkoutId}`;
      const hub = nodes.find((n) => n.id === hubId);
      if (!hub) continue;
      nodes.push({
        id: `s:${t.sessionId}`,
        label: t.labeled ? shortSessionLabel(t.sessionId) : "(unlabeled)",
        cluster: t.checkoutId,
        color: hub.color,
      });
      edges.push({ a: hubId, b: `s:${t.sessionId}` });
    }
    absences = ["facts · unavailable", "retrieval anchors · unavailable"];
  }

  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
    degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
  }
  const clusters = [...new Set(nodes.map((n) => n.cluster))];
  const hubOf = new Map<string, string>();
  for (const c of clusters) {
    const members = nodes.filter((n) => n.cluster === c);
    let best = members[0];
    for (const m of members) {
      if ((degree.get(m.id) ?? 0) > (degree.get(best.id) ?? 0)) best = m;
    }
    hubOf.set(c, best.id);
  }
  return {
    nodes: nodes.map((n) => ({
      ...n,
      degree: degree.get(n.id) ?? 0,
      isHub: hubOf.get(n.cluster) === n.id,
    })),
    edges,
    clusters,
    absences,
  };
}

export type PlacedNode = ScopedNode & {
  x: number;
  y: number;
  r: number;
  labelSide: "left" | "right";
};

export type ScopedLayout = {
  nodes: PlacedNode[];
  byId: Map<string, PlacedNode>;
  edges: GraphEdge[];
};

/** Plate cluster geography for the tracedecay constellation. */
const TD_CENTERS: Record<string, [number, number]> = {
  messages: [0.265, 0.235],
  observations: [0.66, 0.225],
  sessions: [0.44, 0.5],
  checkouts: [0.215, 0.66],
  tools: [0.45, 0.79],
  agents: [0.76, 0.5],
};

export function layoutScoped(w: number, h: number, g: ScopedGraph): ScopedLayout {
  const m = Math.min(w, h);
  const centers = new Map<string, { x: number; y: number }>();
  g.clusters.forEach((c, i) => {
    const td = TD_CENTERS[c];
    if (td) {
      centers.set(c, { x: td[0] * w, y: td[1] * h });
      return;
    }
    const n = g.clusters.length;
    const th = (i / Math.max(1, n)) * Math.PI * 2 - Math.PI / 2;
    const rad = n === 1 ? 0 : m * 0.28;
    centers.set(c, { x: w * 0.47 + Math.cos(th) * rad, y: h * 0.48 + Math.sin(th) * rad * 0.9 });
  });

  const placed: PlacedNode[] = [];
  const byId = new Map<string, PlacedNode>();
  for (const c of g.clusters) {
    const center = centers.get(c)!;
    const members = g.nodes.filter((n) => n.cluster === c);
    const sats = members.filter((n) => !n.isHub);
    // clusters with many satellites earn a wider orbit
    const orbit = 0.82 + Math.min(0.6, sats.length * 0.055);
    members.forEach((n) => {
      let x = center.x;
      let y = center.y;
      if (!n.isHub) {
        const si = sats.indexOf(n);
        const rng = mulberry32(hash(n.id));
        let th = (si / Math.max(1, sats.length)) * Math.PI * 2 + (rng() - 0.5) * 0.55 + hash(c) % 7;
        // keep the band right of the hub clear: the hub label lives there
        if (Math.cos(th) > 0.86) th += Math.sin(th) >= 0 ? 0.5 : -0.5;
        let rad = m * (0.095 + (si % 2) * 0.05 + rng() * 0.03) * orbit;
        if (Math.cos(th) > 0.45) rad *= 1.3;
        x += Math.cos(th) * rad * 1.25;
        y += Math.sin(th) * rad * 0.92;
      }
      const r = n.isHub ? 5.5 + Math.min(6, n.degree * 0.55) : 2 + Math.min(2.4, n.degree * 0.5);
      x = Math.max(14, Math.min(w - 14, x));
      y = Math.max(40, Math.min(h - 46, y));
      const p: PlacedNode = { ...n, x, y, r, labelSide: "right" };
      placed.push(p);
      byId.set(n.id, p);
    });
  }

  // resolve label collisions: hubs anchor, satellites give way
  type Rect = { x0: number; y0: number; x1: number; y1: number };
  const rects: Rect[] = [];
  const hits = (r: Rect) =>
    rects.some((o) => r.x0 < o.x1 && r.x1 > o.x0 && r.y0 < o.y1 && r.y1 > o.y0);
  const ordered = [...placed].sort((a, b) => Number(b.isHub) - Number(a.isHub));
  for (const n of ordered) {
    const est = n.label.length * (n.isHub ? 6.8 : 5.6);
    const anchor = centers.get(n.cluster)!;
    let side: "left" | "right" = !n.isHub && n.x < anchor.x - 2 ? "left" : "right";
    if (side === "left" && n.x - n.r - 8 - est < 4) side = "right";
    if (side === "right" && n.x + n.r + 8 + est > w - 4) side = "left";
    const rectAt = (y: number): Rect => {
      const x0 = side === "right" ? n.x + n.r + 6 : n.x - n.r - 6 - est;
      return { x0, y0: y - 7, x1: x0 + est, y1: y + 7 };
    };
    let done = false;
    for (const dy of n.isHub ? [0] : [0, 13, -13, 26, -26, 39, -39]) {
      const r = rectAt(n.y + dy);
      if (!hits(r)) {
        n.y += dy;
        rects.push(r);
        done = true;
        break;
      }
    }
    if (!done) rects.push(rectAt(n.y));
    n.labelSide = side;
  }
  return { nodes: placed, byId, edges: g.edges };
}
