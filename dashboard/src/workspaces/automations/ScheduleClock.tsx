import { useMemo, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';

import type {
  AutomationJobsPayloadV1, AutomationRunRowV1, AutomationSchedulerStatusV1,
} from '../../contracts/generated.ts';
import { tallied, type ListReading } from '../../data/query/automation.ts';
import type { PayloadReadState } from '../../ui/ReadSection.tsx';
import { Stage } from '../../viz/scene/Stage';
import { drawClock, type Stop } from './scheduleDial.ts';
import {
  dueSummary, epochSeconds, formatUtc, jobScheduleWord, jobTaskKey,
  latestRunForKey, schedulerReading, type Inspected,
} from './ledger.ts';

type ClockProps = {
  visible: boolean;
  scheduler: PayloadReadState<AutomationSchedulerStatusV1>;
  jobs: PayloadReadState<AutomationJobsPayloadV1>;
  runs: ListReading<AutomationRunRowV1> | null;
  ledgerState: string | null;
  target: string | null;
  openLedger: (identity: Inspected | null) => void;
  refreshing: boolean;
  refresh: () => void;
};

type ScheduleStop = Stop & {
  identity: Inspected;
  detail: string;
  latest?: Pick<AutomationRunRowV1, 'run_id' | 'status'>;
};

const words = (text: string) => text.replaceAll('_', ' ');

export function ScheduleClock({ visible, scheduler, jobs, runs, ledgerState, target, openLedger, refreshing, refresh }: ClockProps) {
  const status = scheduler.kind === 'ready' ? scheduler.value : null;
  const queue = jobs.kind === 'ready' ? jobs.value : null;
  const reading = status && schedulerReading(status);
  const jobList = queue && tallied(queue.jobs, queue.count, 'jobs');
  const due = status && dueSummary(status.tasks);
  const [history, setHistory] = useState(false);
  const [scheduleId, setScheduleId] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const travel = useRef(0);
  const schedules = useMemo(() => {
    const stops: ScheduleStop[] = [];
    for (const task of status?.tasks ?? []) {
      const reason = task.skip_reason && words(task.skip_reason);
      stops.push({
        id: `task:${task.task}`, identity: { kind: 'task', task: task.task },
        name: words(task.task), state: task.due ? 'due' : reason || 'not due',
        detail: [task.task, task.due ? 'Due now' : 'Not due', reason && `Skip · ${reason}`].filter(Boolean).join(' · '),
        latest: task.last_scheduler_run ?? undefined,
      });
    }
    for (const job of queue?.jobs ?? []) {
      const schedule = jobScheduleWord(job);
      stops.push({
        id: `job:${job.id}`, identity: { kind: 'job', jobId: job.id },
        name: job.name, state: job.enabled ? schedule : 'disabled',
        detail: `${jobTaskKey(job.id)} · ${job.enabled ? 'Enabled' : 'Disabled'} · ${schedule}`,
        latest: runs ? latestRunForKey(runs.rows, jobTaskKey(job.id)) : undefined,
      });
    }
    return stops;
  }, [status, queue, runs]);
  const records = useMemo(() => (runs?.rows ?? []).map((run): ScheduleStop => ({
    id: `run:${run.run_id}`, identity: { kind: 'run', runId: run.run_id },
    name: words(run.task_key), state: run.status, start: epochSeconds(run.started_at),
    detail: `${run.run_id} · ${run.trigger} · ${run.status}${run.error ? ' · ' + run.error : ''}`,
  })), [runs]);

  const stops = history ? records : schedules;
  const id = history ? runId : scheduleId;
  const index = id === null ? 0 : stops.findIndex((stop) => stop.id === id);
  const selected = stops[index];
  const time = history ? selected?.start : status?.now;
  const latest = selected?.latest;
  const latestId = latest?.run_id;
  const inPage = latestId && records.some((record) => record.id === `run:${latestId}`);
  const gaps = [
    scheduler.kind === 'blocked' && `Scheduler · ${words(scheduler.state)}`,
    jobs.kind === 'blocked' && `Jobs · ${words(jobs.state)}`,
    jobList && !jobList.complete && jobList.reason,
    ledgerState && `Runs · ${words(ledgerState)}`,
    runs && !runs.complete && runs.reason,
  ].filter(Boolean).join('  /  ');

  function move(delta: number) {
    const update = history ? setRunId : setScheduleId;
    update((current) => {
      const from = current === null ? 0 : stops.findIndex((stop) => stop.id === current);
      return stops[Math.max(0, Math.min(stops.length - 1, from + delta))]?.id ?? null;
    });
  }
  function pick(key: string) {
    if (key === 'dial') {
      setHistory(!history);
      return;
    }
    if (history) setRunId(key);
    else setScheduleId(key);
  }
  function emptyReason() {
    if (index < 0) return 'Selection outside the current reading';
    if (!history) {
      if (status?.status === 'blocked_reset_required') return 'Scheduler reset required';
      return !status || !jobList?.complete ? 'Schedule incomplete' : 'No task readings or jobs';
    }
    if (!runs) return 'Run ledger unread';
    return runs.complete ? 'No recorded runs' : 'No runs in this partial page';
  }
  const empty = emptyReason();

  return (
    <section className="td-clock" aria-label="Automation clock">
      <header>
        <div>
          <h1 className="sr-only">Automations</h1>
          <p>{target ?? 'Project unconfirmed'}{reading && ` · ${reading.word}`}</p>
        </div>
        <div className="clock-controls">
          <button type="button" onClick={refresh} disabled={refreshing} aria-label="Refresh automation readings" title="Refresh readings">
            <RefreshCw size={16} aria-hidden />
          </button>
          <button type="button" onClick={() => openLedger(null)}>Ledger &amp; controls <ArrowUpRight size={16} aria-hidden /></button>
        </div>
      </header>
      <div className="clock-toolbar">
        <div role="group" aria-label="Clock view" className="clock-controls">
          <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>Schedule</button>
          <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>Runs{runs && ` · ${records.length} loaded`}</button>
        </div>
        <p>{history ? 'Run start' : 'Daemon reading'} · {time != null ? `${formatUtc(time)} UTC` : 'Time unavailable'}</p>
      </div>
      {gaps && <p className="clock-gap" role="status">{gaps}</p>}
      <div className="clock-stage" onPointerDownCapture={() => { travel.current = 0; }}>
        {visible && (
          <Stage
            label={history ? 'Loaded run starts, newest first' : 'Scheduler tasks and user jobs'}
            draw={(frame) => drawClock(frame, stops, index, time, history, empty)}
            selectedId={selected?.id}
            onPick={pick}
            onDrag={stops.length > 1 ? (dx, dy) => {
              travel.current -= Math.abs(dx) > Math.abs(dy) ? dx : dy;
              const steps = Math.trunc(travel.current / 40);
              if (steps) {
                move(steps);
                travel.current -= 40 * steps;
              }
            } : undefined}
            touchAction="pan-y"
          />
        )}
      </div>
      <footer>
        <div className="clock-toolbar">
          <div role="group" aria-label="Move selection" className="clock-controls">
            <button type="button" aria-label="Previous reading" disabled={index <= 0} onClick={() => move(-1)}><ChevronUp size={18} aria-hidden /></button>
            <span>{selected ? `${index + 1} / ${stops.length}` : '—'}</span>
            <button type="button" aria-label="Next reading" disabled={index >= stops.length - 1} onClick={() => move(1)}><ChevronDown size={18} aria-hidden /></button>
          </div>
          <p>{history ? 'Newest first' : status && due && `${due.due} of ${due.total} tasks due · ${status.scheduler_tick_secs}s tick`}</p>
        </div>
        <div className="clock-selection">
          <div aria-live="polite" aria-atomic="true">
            <h2>{selected?.name ?? empty}</h2>
            {selected && <p>{selected.detail}</p>}
            {selected && !history && (
              latest ? <p>
                {selected.identity.kind === 'task' ? 'Last scheduled run' : 'Latest loaded run'} · {latest.status} · {' '}
                {inPage ? (
                  <button type="button" onClick={() => { setRunId(`run:${latest.run_id}`); setHistory(true); }}>{latestId} ↗</button>
                ) : `${latestId} · ${runs ? 'outside loaded page' : 'ledger unread'}`}
              </p> : <p>{selected.identity.kind === 'task' ? 'No scheduled run recorded' : runs ? 'No matching run on this page' : 'Run ledger unread'}</p>
            )}
            {!selected && <p>{history ? 'The ledger reports starts after the daemon records them.' : reading?.sentence ?? 'Open the ledger to check each data source.'}</p>}
          </div>
          {selected ? (
            <button type="button" onClick={() => openLedger(selected.identity)}>Inspect {selected.identity.kind} <ArrowUpRight size={16} aria-hidden /></button>
          ) : history ? (
            <button type="button" onClick={() => setHistory(false)}>Check due tasks</button>
          ) : (
            <button type="button" onClick={() => openLedger(null)}>Check scheduler</button>
          )}
        </div>
      </footer>
    </section>
  );
}
