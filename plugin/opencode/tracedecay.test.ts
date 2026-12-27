import assert from "node:assert/strict"
import { test } from "node:test"
import mcpModule from "./tracedecay-mcp.ts"
import hookModule, { SessionLocations } from "./tracedecay.ts"

const HERE = "/repo/here"
const ELSEWHERE = "/repo/elsewhere"

function located(type: string, sessionID: string, directory: string) {
  return { type, location: { directory }, data: { sessionID } }
}

function boundary(sessionID: string, type = "session.execution.succeeded") {
  return { id: "event", type, data: { sessionID } }
}

test("each installed module's setup registers its OpenCode surface", async () => {
  const servers: Record<string, unknown> = {}
  await mcpModule.setup({
    location: { directory: HERE },
    mcp: {
      transform: async (edit: (editor: { set(name: string, server: unknown): void }) => void) =>
        edit({ set: (name, server) => (servers[name] = server) }),
    },
  } as never)
  assert.deepEqual(servers, {
    tracedecay: { type: "local", command: ["tracedecay", HERE, "--mcp"], environment: { TRACEDECAY_MCP_ANSWERS: "text" } },
  })

  const hooks: string[] = []
  let subscription: AbortSignal | undefined
  const dispose = (await hookModule.setup({
    location: { directory: HERE },
    session: { hook: async (name: string) => void hooks.push(`session.${name}`) },
    tool: { hook: async (name: string) => void hooks.push(`tool.${name}`) },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        subscription = signal
        return (async function* () {})()
      },
    },
  } as never)) as () => void
  assert.deepEqual(hooks, ["tool.execute.after"])
  assert.equal(subscription?.aborted, false)
  dispose()
  assert.equal(subscription?.aborted, true)
})

test("only the owning location dispatches an unlocated execution boundary", () => {
  const sessions = new SessionLocations(HERE)

  assert.equal(sessions.observe(boundary("ses_unseen")), undefined)

  sessions.observe(located("session.created", "ses_here", HERE))
  sessions.observe(located("session.tool.success", "ses_there", ELSEWHERE))
  assert.equal(sessions.observe(boundary("ses_here")), "ses_here")
  assert.equal(sessions.observe(boundary("ses_here", "session.execution.failed")), "ses_here")
  assert.equal(sessions.observe(boundary("ses_here", "session.execution.interrupted")), "ses_here")
  assert.equal(sessions.observe(boundary("ses_there")), undefined)
  assert.equal(sessions.observe(boundary("ses_here", "session.execution.started")), undefined)

  sessions.observe({ type: "session.deleted", data: { sessionID: "ses_here" } })
  assert.equal(sessions.observe(boundary("ses_here")), undefined)
})

test("session moves transfer execution boundaries to the new location only", () => {
  const here = new SessionLocations(HERE)
  const elsewhere = new SessionLocations(ELSEWHERE)
  for (const directory of [HERE, ELSEWHERE, HERE]) {
    const event = located("session.step.started", "ses_moving", directory)
    here.observe(event)
    elsewhere.observe(event)
    assert.equal(here.observe(boundary("ses_moving")), directory === HERE ? "ses_moving" : undefined)
    assert.equal(elsewhere.observe(boundary("ses_moving")), directory === ELSEWHERE ? "ses_moving" : undefined)
  }
})
