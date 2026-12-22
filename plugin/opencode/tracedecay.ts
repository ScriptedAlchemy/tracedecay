import { execFile } from "node:child_process"
import { toUSVString } from "node:util"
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

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\x00-\x1f]/u.test(value) && toUSVString(value) === value
}

function validOrdinal(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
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

  observe(event: StreamEvent): string | undefined {
    const data = event?.data as { sessionID?: unknown } | undefined
    const sessionID = data?.sessionID
    if (!validId(sessionID)) return

    // A deletion or move can invalidate an old route even when the event
    // cannot establish a new one.
    if (event.type === "session.deleted" ||
      (event.location !== undefined && event.location?.directory !== this.directory)) {
      this.owned.delete(sessionID)
      return
    }
    if (!validId(event.type) || "sessionID" in event || "tool" in event || "messageID" in event) return
    const { durable } = event
    if (durable !== undefined && (durable?.aggregateID !== sessionID ||
      !validOrdinal(durable.seq) || !validOrdinal(durable.version))) return
    const boundary = SESSION_BOUNDARY_EVENT_TYPES.has(event.type)
    if ((boundary || event.id !== undefined) && !validId(event.id)) return
    if (event.location) this.owned.add(sessionID)
    if (boundary && this.owned.has(sessionID)) return sessionID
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
      if ([id, sessionID, messageID, tool].every(validId)) {
        await observe({ id, sessionID, messageID, tool })
      }
    })

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal })) {
        const sessionID = sessions.observe(event)
        if (!sessionID) continue
        const { id, type, durable } = event
        await observe({
          id, type, data: { sessionID },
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
