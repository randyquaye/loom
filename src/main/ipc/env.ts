import { deleteEnvVar, getEnvVar, listEnvVars, setEnvVar } from '../env/vars'
import { handle, type IpcDeps } from './registry'

/**
 * Environment variables are stored encrypted. Listing returns masked values, and a
 * single-value read supports reveal and copy in Settings.
 */
export function registerEnvIpc(_deps: IpcDeps): void {
  handle('env:list', ({ scope, projectId }) => listEnvVars(scope, projectId))
  handle('env:get', ({ scope, projectId, name }) => getEnvVar(scope, projectId, name))
  handle('env:set', ({ scope, projectId, name, value }) => setEnvVar(scope, projectId, name, value))
  handle('env:delete', ({ scope, projectId, name }) => deleteEnvVar(scope, projectId, name))
}
