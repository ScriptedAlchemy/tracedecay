import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Channel } from './ScopeBar';
import { CompassFace, stationAngle } from './CompassFace';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  ArrowRight,
  ChevronDown,
  List,
  X,
  BookOpen,
  Bot,
  Boxes,
  Brain,
  Code2,
  Compass,
  GitBranch,
  MessagesSquare,
  Settings,
  Wallet,
  Workflow,
} from 'lucide-react';
import { NavLink, useLocation } from 'react-router';
import type { StorageFindingKindStatusV1 } from '../../contracts/generated.ts';
import { useStorageFindings } from '../../data/query/storageFindings.ts';
import { useScope } from '../../data/scope/store.ts';
import { cn } from '../../ui/cn';
import { WORKSPACES, workspaceForPathname, workspaceNumber, type Workspace } from '../workspaceCatalog.ts';
import { workspaceNavigationTarget } from '../workspaceNavigation.ts';

/** 14-16px monoline glyphs (DESIGN-SYSTEM.md "Brand"). An anatomical Brain
 * icon identifies channel 01; it is never the product logo. */
const ICONS: Record<string, LucideIcon> = {
  brain: Brain,
  explorer: Compass,
  loom: Workflow,
  sessions: MessagesSquare,
  agents: Bot,
  code: Code2,
  knowledge: BookOpen,
  delivery: GitBranch,
  automations: Boxes,
  observatory: Activity,
  costs: Wallet,
  settings: Settings,
};

/**
 * What the app-wide Doctor dot is allowed to say.
 *
 * Three states, not two. `unknown` exists because a storage-findings read that
 * never resolved is not a clean bill of health, and rendering it as one turns
 * a broken health check into an all-clear on the app's most global indicator.
 */
type DoctorHealth = 'healthy' | 'attention' | 'unknown';

/**
 * Presentation on the shared evidence axis: the PATTERN says what kind of
 * evidence this is (solid = measured, dashed = none), the token says what the
 * reading means, and the label says both in words. `unknown` is therefore
 * distinguishable from `healthy` without seeing colour at all.
 */
const DOCTOR_HEALTH: Record<
  DoctorHealth,
  { pattern: string; ink: string; label: string }
> = {
  healthy: {
    pattern: 'var(--ev-measured)',
    ink: 'text-state-ready',
    label: 'Doctor storage findings: measured healthy',
  },
  attention: {
    pattern: 'var(--ev-measured)',
    ink: 'text-state-partial',
    label: 'Doctor storage findings: measured findings need attention',
  },
  unknown: {
    pattern: 'var(--ev-unknown)',
    ink: 'text-state-unknown',
    label: 'Doctor storage findings: could not be read, health unknown',
  },
};

/**
 * How one storage-finding producer reads for the global dot.
 *
 * A producer only counts as health when it looked (`real`) and found
 * nothing. Anything it did observe is a finding. Everything else, a source the
 * canonical report only partially observed, or a producer unsupported on this
 * store established nothing either way, and reporting "no evidence" as a clean
 * bill of health is the whole defect this dot exists to avoid.
 */
function kindHealth(status: StorageFindingKindStatusV1): DoctorHealth {
  if (status.observed_entries > 0) return 'attention';
  switch (status.state) {
    case 'real':
      return 'healthy';
    case 'partial':
    case 'unsupported':
      return 'unknown';
    default: {
      const unhandled: never = status.state;
      return unhandled;
    }
  }
}

/** The single Doctor dot (plan 11a): one mark, never a count, never another
 * badge, but it reports its own reading rather than only its worst one. */
function DoctorDot({ health }: { health: DoctorHealth }) {
  const presentation = DOCTOR_HEALTH[health];
  return (
    <span
      role="status"
      aria-label={presentation.label}
      data-doctor-health={health}
      className={cn(
        'absolute right-1 top-1 size-2 border border-current',
        presentation.ink,
      )}
      // The evidence patterns are drawn in `currentColor`, so the ink token
      // above colours the fill and the pattern carries the evidence class.
      style={{ backgroundImage: presentation.pattern }}
    />
  );
}

/**
 * The global Doctor reading.
 *
 * Every transport outcome used to return `false` here, so "the storage-findings
 * read is broken" and "the system is verified healthy" rendered as the same
 * pixels on the app-wide indicator. A read that failed, has not landed, or came
 * back with nothing to read is `unknown`; only a resolved report whose every
 * producer looked and found nothing is `healthy`.
 *
 * Read through {@link useStorageFindings}, which owns the key, the route, the
 * generated contract, and the poll. Observatory reads the same entry; when this
 * file named its own period the two disagreed, and the shared entry took the
 * shorter one regardless of what was written here.
 */
function useDoctorHealth(): DoctorHealth {
  const findings = useStorageFindings();
  const result = findings.data;
  if (!result || result.outcome === 'transport') return 'unknown';
  const statuses = result.envelope.payload.storage_kind_statuses;
  // A report naming no producers has established nothing about this store.
  if (statuses.length === 0) return 'unknown';
  const readings = statuses.map(kindHealth);
  if (readings.includes('attention')) return 'attention';
  if (readings.includes('unknown')) return 'unknown';
  return 'healthy';
}

interface StationDialog {
  channel: Workspace | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}

export function NavRail({ dialog }: { dialog?: StationDialog }) {
  const health = useDoctorHealth();
  if (!dialog) return <StationLinks health={health} />;
  const { channel, open, onOpenChange, onCloseAutoFocus } = dialog;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Trigger
        className="td-shell-station"
        aria-label={channel ? `Open workspaces, currently ${channel.label}` : 'Open workspaces'}
        aria-description={health === 'attention' ? DOCTOR_HEALTH[health].label : undefined}
        title={health === 'attention' ? DOCTOR_HEALTH[health].label : 'Choose a workspace'}
      >
        <span className="td-shell-bezel">
          <Compass aria-hidden size={21} strokeWidth={1.5} />
          {!open && health === 'attention' && <DoctorDot health={health} />}
        </span>
        <Channel channel={channel} />
        <ChevronDown aria-hidden size={13} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="td-shell-curtain" />
        <Dialog.Content
          className="td-shell-panel td-shell-navigator"
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          onOpenAutoFocus={(event) => {
            const current = (event.target as HTMLElement).querySelector<HTMLElement>('a[aria-current="page"]');
            if (current) {
              event.preventDefault();
              current.focus();
            }
          }}
        >
          <Dialog.Title className="sr-only">Choose a workspace</Dialog.Title>
          <StationLinks health={health} onTravel={() => onOpenChange(false)} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const count = WORKSPACES.length;
const wrap = (index: number) => ((index % count) + count) % count;

/** Same anchors and tab order in both layouts. Only the bearing changes while
 * exploring. The route remains authoritative until a link is followed. */
function StationLinks({ health, onTravel }: { health: DoctorHealth; onTravel?: () => void }) {
  const scope = useScope((state) => state.scope);
  const location = useLocation();
  const current = workspaceForPathname(location.pathname);
  const [dial, setDial] = useState(() => !!onTravel &&
    !window.matchMedia?.('(max-height: 540px), (max-width: 295px), (forced-colors: active)').matches);
  const [bearing, setBearing] = useState(() => Math.max(0, WORKSPACES.findIndex(w => w === current)));
  const links = useRef<(HTMLAnchorElement | null)[]>([]);
  const selected = wrap(bearing);
  const preview = WORKSPACES[selected]!;
  function point(index: number) {
    // Cross the twelve o'clock seam by the shortest arc.
    setBearing(previous => previous + wrap(index - previous + count / 2) - count / 2);
  }
  function step(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const index = links.current.indexOf(event.target as HTMLAnchorElement);
    const from = index >= 0 ? index : selected;
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight': next = from + 1; break;
      case 'ArrowUp':
      case 'ArrowLeft': next = from - 1; break;
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    links.current[wrap(next)]?.focus();
  }
  function aim(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left - rect.width / 2;
    const y = event.clientY - rect.top - rect.height / 2;
    if (Math.hypot(x, y) < 14) return;
    point(Math.floor(Math.atan2(x / rect.width, -y / rect.height) * count / (2 * Math.PI)));
  }
  return (
    <nav
      aria-label="Workspaces"
      aria-description="Use the arrow keys to explore, then Enter to travel."
      className="td-shell-nav w-[var(--shell-rail)] max-md:w-[var(--shell-rail-compact)]"
      data-layout={dial ? 'compass' : 'list'}
      onKeyDown={step}
    >
      <div className="td-shell-panel-head">
        <div data-brand>
          <span aria-hidden className="td-trace-tail"><i /><i /><i /><i /></span>
          <span className="td-wordmark">TraceDecay</span>
        </div>
        <button type="button" className="td-shell-key" onClick={() => setDial(!dial)}>
          {dial ? <List size={16} /> : <Compass size={16} />}
          {dial ? 'List' : 'Compass'}
        </button>
        {onTravel && (
          <Dialog.Close className="td-shell-key" aria-label="Close workspaces"><X size={16} /></Dialog.Close>
        )}
      </div>
      <div className="td-shell-stations">
        {dial && (
          <div
            className="td-shell-optics"
            title="Drag to point the compass, then select the workspace below"
            aria-hidden
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              aim(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) aim(event);
            }}
          >
            <CompassFace bearing={bearing} />
          </div>
        )}
        {WORKSPACES.map(({ path, label, taskHint }, index) => {
          const Icon = ICONS[path] ?? Boxes;
          const target = workspaceNavigationTarget(scope, path, location);
          const angle = stationAngle(index);
          const dx = Math.sin(angle);
          const offset = `max(var(--half-key), calc(${Math.abs(dx)} * (50% - var(--half-key))))`;
          return (
            <NavLink
              key={path}
              ref={(link) => { links.current[index] = link; }}
              to={target.to}
              replace={target.replace}
              preventScrollReset={target.replace}
              aria-label={label}
              aria-description={taskHint}
              data-pointed={selected === index}
              onFocus={() => point(index)}
              onPointerEnter={(event) => { if (event.pointerType === 'mouse') point(index); }}
              onClick={(event) => {
                if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.button === 0) {
                  onTravel?.();
                }
              }}
              style={dial ? {
                left: `calc(50% ${dx < 0 ? '-' : '+'} ${offset})`,
                top: `${50 - 42 * Math.cos(angle)}%`,
              } : undefined}
            >
              <Icon aria-hidden size={16} strokeWidth={1.6} />
              <span aria-hidden className="td-value">{workspaceNumber(path)}</span>
              <span>{label}</span>
              {!dial && <small>{taskHint}</small>}
              {path === 'observatory' && <DoctorDot health={health} />}
            </NavLink>
          );
        })}
      </div>
      {dial && (
        <div className="td-shell-course">
          <button type="button" onClick={() => links.current[selected]?.click()}>
            {preview.label} <ArrowRight aria-hidden size={16} />
          </button>
          <span>{preview.taskHint}</span>
        </div>
      )}
    </nav>
  );
}
