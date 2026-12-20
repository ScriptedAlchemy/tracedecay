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
  readonly type: string
  readonly location?: { readonly directory: string }
  readonly data?: unknown
}

export function sessionOf(event: { readonly data?: unknown }): string | undefined {
  const data = event.data as { sessionID?: unknown } | undefined
  return typeof data?.sessionID === "string" ? data.sessionID : undefined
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
    if (!event.location) return
    if (event.location.directory === this.directory) {
      this.owned.add(sessionID)
    } else {
      this.owned.delete(sessionID)
    }
  }

  isSessionBoundary(event: StreamEvent): boolean {
    const sessionID = sessionOf(event)
    return (
      SESSION_BOUNDARY_EVENT_TYPES.has(event.type) &&
      sessionID !== undefined &&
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

    await ctx.tool.hook("execute.after", async ({ id, sessionID, messageID, tool }) => {
      await observe({ id, sessionID, messageID, tool })
    })

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal })) {
        sessions.observe(event)
        if (sessions.isSessionBoundary(event)) await observe(event)
      }
    })().catch((error) => {
      if (!signal.aborted) console.error("TraceDecay observation stream stopped", error)
    })
    return () => controller.abort()
  },
}

export default TraceDecayPlugin
