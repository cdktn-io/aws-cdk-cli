import type { IDeploymentEngine } from '../deployment-engine';

/**
 * Whether `x` has the shape of an `IDeploymentEngine`
 */
export function isDeploymentEngine(x: any): x is IDeploymentEngine {
  return x != null
    && Array.isArray(x.engineIds)
    && x.engineIds.length > 0
    && x.engineIds.every((id: unknown) => typeof id === 'string' && id.length > 0)
    && ['capabilities', 'prepare', 'execute', 'destroy', 'outputs'].every(m => typeof x[m] === 'function');
}
