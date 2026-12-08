import * as path from 'node:path';
import * as cxapi from '@aws-cdk/cloud-assembly-api';
import { ResourceImpact } from '@aws-cdk/cloudformation-diff';
import chalk from 'chalk';
import type { DeployOptions } from '../../../actions/deploy';
import { buildParameterMap } from '../../../actions/deploy/private';
import type { DestroyOptions } from '../../../actions/destroy';
import type { DestructiveChange } from '../../../payloads';
import { PermissionChangeType } from '../../../payloads';
import { AbortError, ToolkitError } from '../../../toolkit/toolkit-error';
import type { DeployedStack, DestroyedStack } from '../../../toolkit/types';
import { formatTime } from '../../../util';
import type { SdkProvider } from '../../aws-auth/private';
import { noDeploymentEngineError } from '../../cloud-assembly/private/deployables';
import type { IoHelper } from '../../io/private';
import { IO } from '../../io/private';
import type { PluginHost } from '../../plugin';
import type {
  DeploymentEngineSettings,
  EngineCapabilities,
  EngineContext,
  EngineDestructiveChange,
  EngineProgressEvent,
  EngineResult,
  EngineStack,
  EngineSuccessResult,
  IDeploymentEngine,
} from '../deployment-engine';

export interface EngineDeploymentsProps {
  readonly pluginHost: PluginHost;
  readonly ioHelper: IoHelper;
  readonly sdkProvider: () => Promise<SdkProvider>;
  readonly settings?: DeploymentEngineSettings;
}

export interface EngineDeployArgs {
  readonly options: DeployOptions;
  readonly concurrency: number;
  readonly current: number;
  readonly total: number;
  readonly synthDurationMs: number;
}

export interface EngineDestroyArgs {
  readonly options: DestroyOptions;
  readonly action: 'deploy' | 'destroy';
  readonly current: number;
  readonly total: number;
}

/**
 * Deploys and destroys the `cdk:deployable` artifacts of one toolkit action
 * through the deployment engines registered on the plugin host.
 */
export class EngineDeployments {
  private readonly engineStacks = new Map<cxapi.DeployableArtifact, Promise<EngineStack>>();
  private readonly notices = new Map<cxapi.DeployableArtifact, string[]>();

  constructor(private readonly props: EngineDeploymentsProps) {
  }

  /**
   * Throw `NoDeploymentEngine` unless every non-CloudFormation stack has a registered engine
   */
  public requireEngines(stacks: cxapi.IDeployableArtifact[]) {
    for (const stack of stacks) {
      if (!cxapi.CloudFormationStackArtifact.isCloudFormationStackArtifact(stack)) {
        this.engineFor(stack);
      }
    }
  }

  /**
   * Check the deploy options against each engine stack's capabilities, before any work.
   *
   * Throws for an option a stack's engine cannot honour, and records notices for
   * defaults it does not honour, which `deployStack` prints.
   */
  public async checkDeployOptions(stacks: cxapi.IDeployableArtifact[], options: DeployOptions) {
    for (const artifact of stacks) {
      if (cxapi.CloudFormationStackArtifact.isCloudFormationStackArtifact(artifact)) {
        continue;
      }
      const engine = this.engineFor(artifact);
      const stack = await this.engineStack(asDeployable(artifact));
      this.notices.set(asDeployable(artifact), checkOptions(stack, engine.capabilities(stack), options, this.stackParameters(stack, options)));
    }
  }

  /**
   * Deploy one engine stack: prepare, ask for approval, execute, report outputs
   */
  public async deployStack(artifact: cxapi.IDeployableArtifact, args: EngineDeployArgs): Promise<DeployedStack> {
    const ioHelper = this.props.ioHelper;
    const engine = this.engineFor(artifact);
    const stack = await this.engineStack(asDeployable(artifact));
    const context = this.context(stack, args.options.abort);
    const options = args.options;

    if (args.total !== 1) {
      await ioHelper.defaults.info(chalk.bold(stack.displayName));
    }
    for (const notice of this.notices.get(asDeployable(artifact)) ?? []) {
      await ioHelper.notify(IO.CDK_TOOLKIT_I5600.msg(`${stack.displayName}: ${notice}`, this.progressPayload(stack, { message: notice, status: 'info' })));
    }

    const capabilities = engine.capabilities(stack);
    const prepared = await engine.prepare(stack, {
      parameters: capabilities.parameters ? this.stackParameters(stack, options) : undefined,
      usePreviousParameters: capabilities.parameters ? options.parameters?.keepExistingParameters : undefined,
      tags: capabilities.tags ? stackTags(stack, options) : undefined,
    }, context);

    // Same approval request as for CloudFormation stacks, so the IoHost's approval policy applies unchanged
    if (!prepared.noOp) {
      const permissionChangeType = toPermissionChangeType(prepared.permissionChange);
      const motivation = permissionChangeType !== PermissionChangeType.NONE
        ? 'Stack includes security-sensitive updates'
        : 'Stack includes updates';
      const question = `${prepared.render()}\n\n${motivation}. Do you wish to deploy these changes?`;
      let confirmed: boolean;
      try {
        confirmed = await ioHelper.requestResponse(IO.CDK_TOOLKIT_I5060.req(question, {
          motivation,
          concurrency: args.concurrency,
          permissionChangeType,
          templateDiffs: {},
          destructiveChanges: prepared.destructiveChanges.map(c => toDestructiveChange(stack, c)),
        }));
      } catch (e) {
        // The approval could not be asked (for example no terminal): the prepared change will not be executed
        await engine.discard?.(stack, prepared, context);
        throw e;
      }
      if (!confirmed) {
        await engine.discard?.(stack, prepared, context);
        throw new AbortError('DeployAborted', 'Deployment cancelled');
      }
    }

    try {
      const startTime = Date.now();
      await context.progress({ message: `deploying... [${args.current}/${args.total}]`, status: 'start' });

      let result: EngineSuccessResult;
      if (prepared.noOp) {
        result = { type: 'success' };
        await engine.discard?.(stack, prepared, context);
      } else {
        result = requireSuccess(await engine.execute(stack, prepared, context), stack, 'deploy');
      }
      const outputs = result.outputs ?? await engine.outputs(stack, context);

      await ioHelper.notify(IO.CDK_TOOLKIT_I5901.msg(chalk.green('\n' + (prepared.noOp
        ? `✅  ${stack.displayName} (no changes)`
        : `✅  ${stack.displayName}`))));
      const deployDuration = Date.now() - startTime;
      await ioHelper.notify(IO.CDK_TOOLKIT_I5000.msg(`\n✨  Deployment time: ${formatTime(deployDuration)}s\n`, { duration: deployDuration }));

      if (Object.keys(outputs).length > 0) {
        const buffer = ['Outputs:'];
        for (const name of Object.keys(outputs).sort()) {
          buffer.push(`${chalk.cyan(stack.id)}.${chalk.cyan(name)} = ${chalk.underline(chalk.cyan(outputs[name]))}`);
        }
        await ioHelper.notify(IO.CDK_TOOLKIT_I5901.msg(buffer.join('\n')));
      }
      if (result.physicalId) {
        await ioHelper.notify(IO.CDK_TOOLKIT_I5901.msg(`Physical id:\n${result.physicalId}`));
      }

      const total = args.synthDurationMs + deployDuration;
      await ioHelper.notify(IO.CDK_TOOLKIT_I5001.msg(`\n✨  Total time: ${formatTime(total)}s\n`, { duration: total }));

      return {
        stackName: stack.stackName,
        environment: { account: stack.environment.account, region: stack.environment.region },
        stackArn: result.physicalId ?? '',
        outputs,
        hierarchicalId: stack.hierarchicalId,
        engine: stack.engine,
        deleteFailures: [],
      };
    } catch (e: any) {
      const code = ToolkitError.isToolkitError(e) ? e.name : 'DeployStackFailed';
      const message = [`❌  ${chalk.bold(stack.stackName)} failed:`, ...(e.name ? [`${e.name}:`] : []), e.message].join(' ');
      // A toolkit error without a cause (an engine result) is fully kept by the code and message: no cause, so it prints once
      throw ToolkitError.isToolkitError(e) && e.cause === undefined
        ? new ToolkitError(code, message)
        : ToolkitError.withCause(code, message, e);
    }
  }

  /**
   * Destroy one engine stack. The caller has already asked for confirmation.
   */
  public async destroyStack(artifact: cxapi.IDeployableArtifact, args: EngineDestroyArgs): Promise<DestroyedStack> {
    const ioHelper = this.props.ioHelper;
    const engine = this.engineFor(artifact);
    const stack = await this.engineStack(asDeployable(artifact));
    const context = this.context(stack, args.options.abort);
    try {
      for (const notice of destroyNotices(args.options)) {
        await context.progress({ message: notice, status: 'info' });
      }
      await ioHelper.notify(IO.CDK_TOOLKIT_I5600.msg(
        chalk.green(`${chalk.blue(stack.displayName)}: destroying... [${args.current}/${args.total}]`),
        this.progressPayload(stack, { message: `destroying... [${args.current}/${args.total}]`, status: 'start' }),
      ));
      const result = requireSuccess(await engine.destroy(stack, context), stack, 'destroy');
      await ioHelper.notify(IO.CDK_TOOLKIT_I5600.msg(
        chalk.green(`\n✅  ${chalk.blue(stack.displayName)}: ${args.action}ed`),
        this.progressPayload(stack, { message: `${args.action}ed`, status: 'complete' }),
      ));
      return {
        environment: { account: stack.environment.account, region: stack.environment.region },
        stackName: stack.stackName,
        stackArn: result.physicalId,
        stackExisted: result.existed ?? true,
      };
    } catch (e: any) {
      await ioHelper.notify(IO.CDK_TOOLKIT_E7900.msg(`\n ❌  ${chalk.blue(stack.displayName)}: ${args.action} failed ${e}`, { error: e }));
      throw e;
    }
  }

  private engineFor(stack: cxapi.IDeployableArtifact): IDeploymentEngine {
    const engine = this.props.pluginHost.deploymentEngines[asDeployable(stack).engine];
    if (!engine) {
      throw noDeploymentEngineError(stack);
    }
    return engine;
  }

  private engineStack(artifact: cxapi.DeployableArtifact): Promise<EngineStack> {
    let ret = this.engineStacks.get(artifact);
    if (!ret) {
      ret = this.resolveEngineStack(artifact);
      this.engineStacks.set(artifact, ret);
    }
    return ret;
  }

  private async resolveEngineStack(artifact: cxapi.DeployableArtifact): Promise<EngineStack> {
    const env = artifact.environment;
    const resolved = env.account !== cxapi.UNKNOWN_ACCOUNT && env.region !== cxapi.UNKNOWN_REGION
      ? env
      : await (await this.props.sdkProvider()).resolveEnvironment(env);
    return {
      id: artifact.id,
      hierarchicalId: artifact.hierarchicalId,
      displayName: artifact.displayName,
      stackName: artifact.stackName,
      engine: artifact.engine,
      entry: artifact.entry,
      entryPath: path.join(artifact.assembly.directory, artifact.entry),
      assemblyDirectory: artifact.assembly.directory,
      engineProperties: { ...artifact.engineProperties },
      environment: { account: resolved.account, region: resolved.region, name: resolved.name },
      tags: { ...artifact.tags },
    };
  }

  private context(stack: EngineStack, abortSignal?: AbortSignal): EngineContext {
    const projectDirectory = this.props.settings?.projectDirectory ?? process.cwd();
    return {
      projectDirectory,
      workspaceDirectory: path.join(
        projectDirectory, '.cdk-engine',
        ...[stack.engine, stack.environment.account, stack.environment.region, stack.stackName].map(safePathSegment),
      ),
      engineConfig: { ...this.props.settings?.config?.[stack.engine] },
      abortSignal,
      progress: (event: EngineProgressEvent) => this.props.ioHelper.notify(
        IO.CDK_TOOLKIT_I5600.msg(`${stack.displayName}: ${event.message}`, this.progressPayload(stack, event)),
      ),
    };
  }

  private progressPayload(stack: EngineStack, event: EngineProgressEvent) {
    return { engine: stack.engine, stackName: stack.stackName, hierarchicalId: stack.hierarchicalId, event };
  }

  private stackParameters(stack: EngineStack, options: DeployOptions): Record<string, string | undefined> {
    const parameterMap = buildParameterMap(options.parameters?.parameters);
    return Object.assign({}, parameterMap['*'], parameterMap[stack.stackName]);
  }
}

/**
 * Refuse options the engine cannot honour; return notices for defaults it does not honour
 */
function checkOptions(
  stack: EngineStack,
  capabilities: EngineCapabilities,
  options: DeployOptions,
  parameters: Record<string, string | undefined>,
): string[] {
  const notices: string[] = [];
  const refuse = (what: string) => {
    throw new ToolkitError(
      'UnsupportedEngineOption',
      `${what} is not supported for stack '${stack.displayName}', which is deployed by deployment engine '${stack.engine}'`,
    );
  };

  let method = options.deploymentMethod;
  if (method?.method === 'hotswap') {
    if (!method.fallback) {
      refuse('hotswap deployment');
    }
    notices.push('deployment engines cannot hotswap; doing a full deployment');
    method = method.fallback;
  }
  if (method?.method === 'execute-change-set') {
    refuse('executing a prepared change set');
  }
  if (method?.method === 'change-set') {
    if (method.execute === false) {
      refuse('preparing a change set without executing it');
    }
    if (method.changeSetName) {
      refuse('the change set name option');
    }
    if (method.importExistingResources) {
      refuse('importing existing resources');
    }
  }

  if (!capabilities.rollback) {
    if (options.rollback === true) {
      refuse('rollback (the engine does not roll back failed deployments; pass --no-rollback)');
    }
    if (options.rollback === undefined) {
      notices.push('the engine does not roll back; a failed deployment keeps the changes made so far');
    }
  }

  if (options.roleArn) {
    refuse('a CloudFormation role (--role-arn)');
  }
  if (options.notificationArns?.length) {
    refuse('notification ARNs');
  }
  if (options.rollbackConfiguration) {
    refuse('rollback triggers');
  }
  if (options.express) {
    refuse('express mode');
  }
  if (options.traceLogs) {
    refuse('tracing CloudWatch logs');
  }
  if (options.tags?.length && !capabilities.tags) {
    refuse('stack tags');
  }
  if (Object.keys(parameters).length > 0 && !capabilities.parameters) {
    refuse('stack parameters');
  }
  if (options.forceDeployment) {
    notices.push('the force option has no effect for this engine');
  }
  return notices;
}

function destroyNotices(options: DestroyOptions): string[] {
  const ret: string[] = [];
  if (options.roleArn) {
    ret.push('the CloudFormation role (--role-arn) is not used by this engine');
  }
  if (options.express) {
    ret.push('express mode has no effect for this engine');
  }
  return ret;
}

function stackTags(stack: EngineStack, options: DeployOptions): Record<string, string> {
  if (options.tags?.length) {
    return Object.fromEntries(options.tags.map(t => [t.Key, t.Value]));
  }
  return stack.tags;
}

function requireSuccess(result: EngineResult, stack: EngineStack, operation: string): EngineSuccessResult {
  if (result.type === 'success') {
    return result;
  }
  const code = result.type === 'partial-apply'
    ? 'EnginePartialApply'
    : result.type === 'locked' ? 'EngineStateLocked' : 'EngineOperationFailed';
  const what = result.type === 'partial-apply'
    ? `${operation} of '${stack.displayName}' failed after making changes, which were not rolled back`
    : result.type === 'locked'
      ? `the state of '${stack.displayName}' is locked by another operation`
      : `${operation} of '${stack.displayName}' failed`;
  throw new ToolkitError(code, `${what}: ${result.message}`);
}

/**
 * Anything other than a known non-broadening value counts as broadening
 */
function toPermissionChangeType(x: unknown): PermissionChangeType {
  switch (x) {
    case 'none':
      return PermissionChangeType.NONE;
    case 'non-broadening':
      return PermissionChangeType.NON_BROADENING;
    default:
      return PermissionChangeType.BROADENING;
  }
}

function toDestructiveChange(stack: EngineStack, change: EngineDestructiveChange): DestructiveChange {
  return {
    stackName: stack.stackName,
    logicalId: change.address,
    resourceType: change.resourceType,
    impact: change.action === 'replace'
      ? ResourceImpact.WILL_REPLACE
      : change.action === 'forget' ? ResourceImpact.WILL_ORPHAN : ResourceImpact.WILL_DESTROY,
  };
}

function asDeployable(stack: cxapi.IDeployableArtifact): cxapi.DeployableArtifact {
  if (!cxapi.DeployableArtifact.isDeployableArtifact(stack)) {
    throw noDeploymentEngineError(stack);
  }
  return stack;
}

function safePathSegment(x: string): string {
  return x.replace(/[^A-Za-z0-9._-]/g, '_');
}
