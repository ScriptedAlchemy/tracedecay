import { useEffect, useRef } from "react";
import { PROJECTS } from "../data/fixtures";
import { TRACEDECAY_PROJECT_ID, tracedecaySessions } from "../data/tracedecay-pack";
import { buildArbor } from "./firingTreeArbor";
import { mountFiringTree } from "./firingTreeScene";

export function FiringTree() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || tracedecaySessions === null) return;
    const checkouts = PROJECTS.find(project => project.id === TRACEDECAY_PROJECT_ID)?.checkouts ?? [];
    const { dispose } = mountFiringTree(el, buildArbor(tracedecaySessions, checkouts));
    return dispose;
  }, []);
  if (tracedecaySessions === null) {
    return <p className="snapshot-brain-absence" role="status">Firing tree unavailable. The profile pack did not supply TraceDecay sessions.</p>;
  }
  return <div className="firing-tree" ref={ref} />;
}
