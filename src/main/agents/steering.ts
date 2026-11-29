/** A turn-boundary race is recoverable; transport/policy errors are not equivalent. */
export class SteeringUnavailableError extends Error {
  readonly code = 'LOOM_STEER_UNAVAILABLE'
}

export function isSteeringUnavailable(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'LOOM_STEER_UNAVAILABLE'
}
