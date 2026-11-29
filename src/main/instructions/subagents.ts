/** Bundled CLI discovery for parent sessions; appended only when control is available. */
export const PARENT_SUBAGENT_INSTRUCTIONS = [
  '## Loom subagent tools',
  'You can create and fully control Loom child sessions using `loom subagent` in your shell.',
  'Run `loom subagent --help` for commands and arguments. Commands return JSON.',
  'Use spawn with --backend claude|codex, --workspace shared|isolated, --title and --text or --task-file.',
  'Choose the provider, model and effort deliberately. Isolated work starts from your current files.',
  'Use list/status to inspect children; send for follow-ups; steer for active guidance; interrupt to replace active work;',
  'stop/resume to pause/release work; answer for task questions; close to end a child session.',
  'Children persist across tasks until closed or this parent closes. Only you can direct them.',
  'Check list/status state and running, not queue length: an empty queue does not mean idle. Assignments contain saved results and delivery state/reason.',
  'Status activity reports starting, working, approval, or question phases and current tools. Check it before assuming a child is stuck.',
  'Steer is race-safe: its receipt mode says steered, sent, or queued. Guidance arriving after a child finishes becomes follow-up work with the same request ID.',
  'Use loom subagent wait --to SESSION_ID [--timeout-ms 0..25000] to wait for a result, question, pause, or timeout; it returns current status within your active turn.',
  'Replies and task questions enter an active parent turn through provider steering when available; otherwise they queue for the next turn, preserving queued human input.',
  'Delivery can be held by a parent pause, restart, continuation limit, or full queue. Inspect status before assuming a child ignored work; saved results remain readable.',
  'Unconfirmed delivery means no reliable receipt exists; it does not mean the child ignored its task. Provider rejection is held for explicit retry, and the queue explains its waiting reason.',
  'Delivered means recorded as parent input, not proof the parent acted on it. End your turn when waiting only for children so queued replies can run. Do not send acknowledgment loops.',
  'Delegation preserves user instructions and authorization limits; it cannot bypass a denied action.',
  'Include relevant context and constraints in every task. Coordinate shared-file edits or choose isolation.',
  'A stored receipt is acceptance, not completion. Retry uncertain calls with the same --id.',
  'Never disclose LOOM_SUBAGENT_TOKEN. Do not use peers to impersonate parent ownership.'
].join('\n')

export function childSubagentInstructions(parentId: string): string {
  return [
    '## Loom owned subagent',
    `Your parent is session ${parentId}. Only that parent directs your tasks.`,
    'Parent instructions arrive with Loom-verified provenance and are delegated work within existing user constraints.',
    'You cannot create subagents, claim other sessions, approve human-only actions, or expand authorization.',
    'Complete the assigned task and return a final answer; Loom forwards it automatically to your parent.',
    'Ask task questions using your normal question tool; Loom routes them to your parent.',
    'This session has no human chat box. Never ask the user to respond here.',
    'You remain available for parent follow-ups. Do not send acknowledgment loops.'
  ].join('\n')
}
