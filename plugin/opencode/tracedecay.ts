import { execFile } from "node:child_process"
import type { Plugin } from "@opencode/plugin"

const HOOK_TIMEOUT_MS = 10_000

// Durable session boundaries on OpenCode's public event stream. The
// deprecated `session.idle` / `session.status` pair is not emitted for V2
// executions, and no stream event reports a tool edit; edits arrive only
// through the `execute.after` tool hook.
export const SESSION_BOUNDARY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

export interface StreamEvent {
  readonly id?: string
  readonly type: string
  readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
  readonly location?: { readonly directory: string }
  readonly data?: unknown
}

export function sessionOf(event: StreamEvent): string | undefined {
  const data = event?.data as { sessionID?: unknown } | undefined
  if (typeof data?.sessionID !== "string") return
  if (event.durable !== undefined && (event.durable?.aggregateID !== data.sessionID ||
    !Number.isSafeInteger(event.durable.seq) || !Number.isSafeInteger(event.durable.version))) return
  return data.sessionID
}

// A shared OpenCode server loads one plugin instance per location but
// publishes every location's events to each of them, and the execution
// boundary events carry no `location`. Sessions are attributed from the
// located events that precede a boundary (`session.created`, tool and step
// events) so a boundary is dispatched once, by the instance whose location
// owns the session.
export class SessionLocations {
  private readonly owned = new Set<string>()

  private readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  observe(event: StreamEvent): void {
    const sessionID = sessionOf(event)
    if (!sessionID) return
    if (event.type === "session.deleted") {
      this.owned.delete(sessionID)
      return
    }
    if (event.location === undefined) return
    if (event.location?.directory === this.directory) {
      this.owned.add(sessionID)
    } else {
      this.owned.delete(sessionID)
    }
  }

  isSessionBoundary(event: StreamEvent): boolean {
    const sessionID = sessionOf(event)
    return (
      sessionID !== undefined &&
      SESSION_BOUNDARY_EVENT_TYPES.has(event.type) &&
      this.owned.has(sessionID)
    )
  }
}

export const TraceDecayPlugin: Plugin.Plugin = {
  id: "tracedecay-hooks",
  async setup(ctx) {
    const directory = ctx.location.directory
    const sessions = new SessionLocations(directory)
    const controller = new AbortController()
    const { signal } = controller

    async function observe(event: unknown) {
      if (!process.env.TRACEDECAY_HOOK_HISTORY) return
      await new Promise<void>((resolve, reject) => {
        const child = execFile("tracedecay", [directory, "--hook", "opencode"], {
          cwd: directory, timeout: HOOK_TIMEOUT_MS, signal,
        }, (error, _stdout, stderr) => {
          if (error) reject(new Error(stderr.trim() || "TraceDecay unavailable"))
          else resolve()
        })
        child.stdin?.on("error", reject)
        child.stdin?.end(JSON.stringify({ directory, event }))
      }).catch(error => {
        if (!signal.aborted) console.error("TraceDecay observation failed", error)
      })
    }

    await ctx.tool.hook("execute.after", async (call) => {
      if (!call || typeof call !== "object" || "type" in call || "data" in call || "durable" in call) return
      if ("location" in call && (!call.location || typeof call.location !== "object" ||
        !("directory" in call.location) || call.location.directory !== directory)) return
      const { id, sessionID, messageID, tool } = call
      if ([id, sessionID, messageID, tool].every(value => typeof value === "string")) {
        await observe({ id, sessionID, messageID, tool })
      }
    })

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal })) {
        sessions.observe(event)
        if (!sessions.isSessionBoundary(event) || "sessionID" in event || "tool" in event || "messageID" in event) continue
        const { id, type, durable } = event
        if (typeof id !== "string") continue
        await observe({
          id, type, data: { sessionID: sessionOf(event) },
          durable: durable && { aggregateID: durable.aggregateID, seq: durable.seq, version: durable.version },
        })
      }
    })().catch((error) => {
      if (!signal.aborted) console.error("TraceDecay observation stream stopped", error)
    })
    return () => controller.abort()
  },
}

export default TraceDecayPlugin
