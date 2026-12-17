const spawnInstructions =
  'Spawn with --backend claude|codex|antigravity, --workspace shared|isolated, --title and --text or --task-file. Choose model and effort within authorization.'

/** Bundled CLI discovery for parent sessions; appended only when control is available. */
export const PARENT_SUBAGENT_INSTRUCTIONS = [
  '## Loom subagent tools',
  'Use `loom subagent --help` for owned-child commands and task examples; `loom subagent COMMAND --help` narrows the help. Operations return JSON.',
  spawnInstructions,
  "When using several subagents, prefer a mix of models across the team when available and consistent with the user's instructions. Some subagents may use the same model as the parent session.",
  'Shared children use this workspace: coordinate edits. Isolated children start from current files. Include the task context and limits; delegation grants no new authorization.',
  'Only the recorded parent can direct its children; they persist until closed or this parent closes. Peers are independent sessions, not child controls.',
  'Use list/status for saved results, delivery state/reason and current running/activity; an empty queue does not mean idle. Command help explains follow-ups, guidance, interruption, pause and task answers.',
  'Mutations require an active, unpaused parent turn. A stored receipt is acceptance, not completion; retry uncertain calls with the same --id and unchanged content.',
  'Use `loom subagent wait --to SESSION_ID --timeout-ms 20000` to await progress; command help explains held and unconfirmed delivery and retry semantics.',
  'End your turn when waiting only for children so queued replies can run. Do not send acknowledgment loops.',
  'Answer task questions only; human approvals stay in the parent conversation.',
  'Never disclose LOOM_SUBAGENT_TOKEN, use peers to impersonate ownership, or delegate around a denied action.'
].join('\n')

const previousParentInstructions = PARENT_SUBAGENT_INSTRUCTIONS.replace(
  spawnInstructions,
  'Spawn with --backend claude|codex, --workspace shared|isolated, --title and --text or --task-file. Choose provider/model/effort within the user authorization.'
)

export function updateParentSubagentInstructions(snapshot: string): string {
  return snapshot.replace(previousParentInstructions, PARENT_SUBAGENT_INSTRUCTIONS)
}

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
