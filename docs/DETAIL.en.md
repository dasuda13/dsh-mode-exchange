# Mode Exchange (dsh-mode-exchange)

## What this plugin is for

In DSH, an Agent mode (Standard / PTC / Code / Research …) is frozen into a plugin composition
**when the session starts**. `agentPresets.select()` only works before the first turn of a session;
`agent-presets/locked` stops it afterwards, and `recompose()` requires a blank Agent.
So for a long-running session, the only official way to change mode is to start a new session.

This plugin offers two complementary paths:

| Capability | Command | What it really does | Cost |
| --- | --- | --- | --- |
| **A. Runtime soft switch** | `/switch-mode <mode>` | Replaces the system prompt, denies the old tools for this session, attaches the new ones | Session ID and history stay; it is **not** a real preset composition |
| **B. Migrate & rebuild** | `/migrate-session --mode <mode>` | Export the log → create a session with the target preset → import the log as a native event sequence | A real mode; but it is a new session ID, and the old session is archived by default |

Both are also reachable from the "Mode Exchange" sidebar panel, and the plugin settings page
holds the defaults.

## A. What the soft switch actually does

Within the current session's scope only, four things happen (all reversible):

1. **Swap the system prompt.** In the `system-prompt/assemble` waterfall, every existing section is
   dropped and replaced by one section describing the target mode (its tool inventory and working
   style).
2. **Deny the old tools for this session.** `agent.ctx.tools.restrict({ deny })` removes
   "present now, absent in target" tools from **both declarations and dispatch** — the model stops
   seeing them and calling them is refused. The restriction lives in the session's own scope layer.
3. **Attach the new tools.** Tools "absent now, present in target" are registered into the session
   scope (via `agent.ctx.tools.register()`; definitions come from `tools.getAll(scope)` on DSH 0.3.0,
   while older hosts also carry a `when` gate).
4. **Route the root tool registry.** The first switch that involves PTC installs one persistent root
   router in the Agent scope (`original` / `native` / `ptc`); later switches only change its delegate
   and never dispose it (disposing `tools.setRoot` leaves a tombstone, so it cannot be rolled back).
   native → PTC delegates to the target `PtcToolRegistry`, registers/denies binding tools in the
   session layer from `bindings(scope)`, and appends the PTC-only instruction plus the SDK rendered
   for the current `toolStep`; PTC → native delegates to native tools read from the layer and removes
   `run_code` and surplus bindings; PTC → PTC diffs against the target bindings. Revert restores the
   original root.

**DSH 0.3.0.** The host removed `tools.definitions(scope)` / `tools.view(scope)`: enumeration now
uses `tools.getAll(scope)` and the restrictable names come from `tools.names(scope).restrictable`.
The plugin supports both. If the tool set cannot be read (missing API / throws / target scope lists
no tools at all), only the system prompt is swapped and a warning goes to `snapshot.warning`, the
command output, the panel and the prompt — current tools are never denied by mistake. Tools a target
preset offers dynamically per Agent (e.g. chat mode's `web_search` / `web_fetch`) are listed in
`names(scope).known`, are never denied, and when not ready yet are reported in `attachFailed` with
a pointer to `/migrate-session`. When either side runs through PTC (`run_code` is the only
`getAll()` result; the real binding tools live in the target `PtcToolRegistry.bindings(scope)`),
the router and layer diff above perform the switch in both directions. If the host lacks
`tools.setRoot` / `selectBaseRoot`, or the target PTC channel instance cannot be obtained, the
switch is still refused with no state change and a pointer to `/migrate-session --mode <target id>`.

A `tools.guard` is installed as a second line of defence. The pre-switch state is snapshotted to
`<data dir>/state/switches.json`, so it survives a plugin rebuild (changing settings re-runs `apply`),
and `/switch-mode --revert` undoes everything.

### Why "soft"

The plugin composition (including subagents, teams and compaction policy) does not change.
Tools, prompts and the native/PTC *executor* can be soft-switched: the session-level persistent root
router delegates to the original root, native tools read from the layer, or the target PTC channel
(DSH 0.3.0-rc.2+, requires `tools.setRoot` / `selectBaseRoot` and target `bindings()`). On hosts
without that API the switch is refused with a pointer to capability B instead of pretending success.

## B. The seven migration steps

```
① export  → <export dir>/exports/<timestamp>-<short id>.jsonl (+ .meta.json with sha256)
② verify  → parseable lines / event count / seq contiguous from 0 / sha256; abort and keep evidence on failure
③ create  → create a session with the target mode as its agentPreset and mount that mode's composition
④ import  → write the exported native event sequence as the new session's constructor seed
⑤ team    → with --team on, call agentTeams.setEnabled(true) on the new session's root Agent
⑥ archive → with --delete-old true, back up and then archive the old session (see below)
⑦ report  → both session IDs, log path, message counts, team state, old-session outcome, timeline
```

Step ④ is a **real import**, not a re-telling: the seed is built exactly like the host's own fork path —
the source event prefix, one `session/end-seed{inherited:true}` marker at index `inheritedEventCount`,
then synthetic closers for any unclosed turn/step and `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`
results for tool calls that never got one.

Step ⑥ is an **archive**, not a delete: DSH has no delete-session API (`workspaceRegistry.delete()`
removes a *workspace*). The session disappears from grouped lists and pinned lists and its activity is
stopped, but the log file stays on disk and `unarchiveSession` can undo it. Some archiving is
*scheduled* rather than immediate, because the command runs inside the very Agent being archived.

## Safety

- Changes from capability A live in the session scope only; the global profile and other sessions are
  untouched, and everything is disposed when the plugin or the session goes away.
- Archiving is on by default but always needs confirmation (`--yes` on the CLI, a dialog in the panel).
  Without confirmation the old session is kept and the report says so.
- A failed import keeps both the new session and the log file, and the report lists the remaining
  manual steps. The ledger at `<data dir>/migrations/<source session id>.json` prevents a second new
  session for the same source, and offers resume or abandon.
- When team switching cannot be probed at runtime, the toggle is disabled with the reason shown; the
  report records "not enabled + reason" rather than a fake success.
