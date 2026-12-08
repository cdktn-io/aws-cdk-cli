import * as cxapi from '@aws-cdk/cloud-assembly-api';
import { ToolkitError } from '../../../toolkit/toolkit-error';

/**
 * Return the stack as a CloudFormation stack, for code that deploys or
 * destroys it. A stack deployed by another engine fails with `NoDeploymentEngine`.
 */
export function requireCloudFormationStackForDeployment(stack: cxapi.IDeployableArtifact): cxapi.CloudFormationStackArtifact {
  if (cxapi.CloudFormationStackArtifact.isCloudFormationStackArtifact(stack)) {
    return stack;
  }
  throw noDeploymentEngineError(stack);
}

/**
 * The error for a stack whose deployment engine is not registered
 */
export function noDeploymentEngineError(stack: cxapi.IDeployableArtifact): ToolkitError {
  const engine = engineOf(stack);
  return new ToolkitError(
    'NoDeploymentEngine',
    `stack '${stack.displayName}' needs deployment engine '${engine}', but no deployment engine is registered for '${engine}'; add the engine's plugin to the "plugin" list in cdk.json`,
  );
}

/**
 * Return the stack as a CloudFormation stack, for an operation that only
 * exists for CloudFormation. A stack deployed by another engine fails with `UnsupportedDeployable`.
 */
export function requireCloudFormationStack(stack: cxapi.IDeployableArtifact, operation: string): cxapi.CloudFormationStackArtifact {
  if (cxapi.CloudFormationStackArtifact.isCloudFormationStackArtifact(stack)) {
    return stack;
  }
  throw new ToolkitError(
    'UnsupportedDeployable',
    `${operation} is not supported for stack '${stack.displayName}', which is deployed by deployment engine '${engineOf(stack)}'`,
  );
}

/**
 * The CloudFormation stacks among `stacks`, for code that only reads CloudFormation data
 */
export function cloudFormationStacksOnly(stacks: cxapi.IDeployableArtifact[]): cxapi.CloudFormationStackArtifact[] {
  return stacks.filter((s): s is cxapi.CloudFormationStackArtifact => cxapi.CloudFormationStackArtifact.isCloudFormationStackArtifact(s));
}

function engineOf(stack: cxapi.IDeployableArtifact): string {
  return cxapi.DeployableArtifact.isDeployableArtifact(stack) ? stack.engine : 'unknown';
}

/**
 * The deployable artifacts of `assembly` itself, in manifest order.
 *
 * Computed here rather than with `CloudAssembly.deployables`, because the
 * assembly may come from the app's own (older) copy of the cloud assembly API.
 */
export function deployablesOf(assembly: cxapi.CloudAssembly): cxapi.IDeployableArtifact[] {
  return assembly.artifacts.filter(cxapi.isDeployable);
}

/**
 * The deployable artifacts of `assembly` and its nested assemblies, breadth first
 */
export function deployablesRecursivelyOf(assembly: cxapi.CloudAssembly): cxapi.IDeployableArtifact[] {
  const ret: cxapi.IDeployableArtifact[] = [];
  const queue = [assembly];
  while (queue.length > 0) {
    const head = queue.shift()!;
    ret.push(...deployablesOf(head));
    queue.push(...head.nestedAssemblies.map(asm => asm.nestedAssembly));
  }
  return ret;
}
