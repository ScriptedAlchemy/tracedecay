# TraceDecay for Codex

The [Codex manifest](.codex-plugin/plugin.json) selects the [graph MCP server](.mcp.json)
and [native hooks](hooks/hooks-codex.json). Launch Codex at the checkout root.
The command `tracedecay . --mcp` exposes the standalone code queries with their schemas.

## Check capture after an install or update

1. In Codex, open `/hooks`. Check that each TraceDecay command you intend to run
   appears, is enabled, and has your approval. Review any modified command and
   plugin content before approving it. Leave intentionally disabled hooks off.
   Codex can skip a hook before TraceDecay starts.
2. Follow the [session capture guide](README-host-bundles.md) with provider
   `codex`. Grant only the session whose prompts and final responses you want
   to keep. TraceDecay cannot verify Codex approval or change it.
3. Check the cursor before and after a turn. Use the same checkout, history
   file, and session ID as the grant.

   ```sh
   printf '%s\n' '{"operation":"capture-status","provider":"codex","sessionId":"your-session-id"}' |
     tracedecay . --history "$TRACEDECAY_HOOK_HISTORY" --conversation
   ```

   `enabled` describes consent. If no event has ever arrived, the command says
   so on stderr. The cursor advances when history commits an
   observation, including an evidence gap. Use `recall` with `target: "messages"`
   to check for the delivered prompt and final response. A manual delivery
   can advance the same cursor without running Codex.
4. If the cursor stays put, check `/hooks` and the host's launch environment.
   Verify that `tracedecay` is on its path and `TRACEDECAY_HOOK_HISTORY`
   names the same private file. If the hook ran and failed, check its stderr
   for the refusal and recovery instructions.
