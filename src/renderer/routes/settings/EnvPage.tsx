import { useCloud } from '../../state/cloud'
import { EnvVarList } from './EnvVarList'

/** Settings "Environment": instance-wide variables injected into every agent process. */
export function EnvPage() {
  // Cloud values live on the runner, so they can only be shown while it can be asked.
  const cloud = useCloud((s) => s.status.state === 'connected')
  return (
    <>
      <EnvVarList
        scope="global"
        projectId={null}
        intro="Available to new agent processes, terminals and run actions on this machine."
      />
      {cloud && (
        <EnvVarList
          cloud
          scope="global"
          projectId={null}
          intro="Available to new agent processes, terminals and run actions in your cloud workspaces."
        />
      )}
    </>
  )
}
