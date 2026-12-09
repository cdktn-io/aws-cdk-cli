import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'fs-extra';
import { StackSelectionStrategy } from '../../lib/api/cloud-assembly';
import type {
  EngineContext,
  EnginePreparedChange,
  EngineResult,
  EngineStack,
  IDeploymentEngine,
} from '../../lib/api/deployment-engine';
import * as deployments from '../../lib/api/deployments';
import { PluginHost } from '../../lib/api/plugin';
import { Toolkit } from '../../lib/toolkit';
import { cdkOutFixture, TestIoHost } from '../_helpers';

interface FakeChange {
  readonly noOp?: boolean;
  readonly permissionChange?: string;
  readonly destructive?: Array<{ address: string; action: 'delete' | 'replace' | 'forget' }>;
}

/**
 * An in-memory deployment engine that records every call
 */
class FakeEngine implements IDeploymentEngine {
  public readonly engineIds = ['fake'];
  public readonly calls: string[] = [];
  public readonly contexts: Record<string, EngineContext> = {};
  public readonly stacks: Record<string, EngineStack> = {};
  public changes: Record<string, FakeChange> = {};
  public executeResults: Record<string, EngineResult> = {};
  public deployedOutputs: Record<string, Record<string, string>> = {};
  public rollback = false;

  public capabilities() {
    return { rollback: this.rollback, parameters: false, tags: false };
  }

  public async prepare(stack: EngineStack, _options: unknown, context: EngineContext): Promise<EnginePreparedChange> {
    this.calls.push(`prepare ${stack.stackName}`);
    this.contexts[stack.stackName] = context;
    this.stacks[stack.stackName] = stack;
    const change = this.changes[stack.stackName] ?? {};
    return {
      noOp: change.noOp ?? false,
      destructiveChanges: change.destructive ?? [],
      permissionChange: (change.permissionChange ?? 'none') as any,
      render: () => `plan for ${stack.stackName}`,
    };
  }

  public async execute(stack: EngineStack, _prepared: EnginePreparedChange, context: EngineContext): Promise<EngineResult> {
    this.calls.push(`execute ${stack.stackName}`);
    await context.progress({ message: `applying ${stack.stackName}`, status: 'progress' });
    return this.executeResults[stack.stackName] ?? { type: 'success', outputs: { Out: `${stack.stackName}-value` } };
  }

  public async discard(stack: EngineStack) {
    this.calls.push(`discard ${stack.stackName}`);
  }

  public async destroy(stack: EngineStack, context: EngineContext): Promise<EngineResult> {
    this.calls.push(`destroy ${stack.stackName}`);
    this.contexts[stack.stackName] = context;
    return { type: 'success' };
  }

  public async outputs(stack: EngineStack) {
    this.calls.push(`outputs ${stack.stackName}`);
    return this.deployedOutputs[stack.stackName] ?? {};
  }
}

let ioHost: TestIoHost;
let toolkit: Toolkit;
let engine: FakeEngine;
let projectDirectory: string;

beforeEach(() => {
  jest.restoreAllMocks();
  ioHost = new TestIoHost();
  engine = new FakeEngine();
  projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-project'));
  const pluginHost = new PluginHost();
  pluginHost.registerDeploymentEngineAlpha(engine);
  toolkit = new Toolkit({
    ioHost,
    pluginHost,
    deploymentEngines: { projectDirectory, config: { fake: { binary: 'fake-bin' } } },
  });
  // The engine path must never reach CloudFormation
  for (const method of ['deployStack', 'destroyStack', 'prepareStack', 'stackExists'] as const) {
    jest.spyOn(deployments.Deployments.prototype, method).mockRejectedValue(new Error(`unexpected CloudFormation call ${method}`));
  }
});

afterEach(() => {
  fs.removeSync(projectDirectory);
});

async function deploy(options: Parameters<Toolkit['deploy']>[1] = {}) {
  const cx = await cdkOutFixture(toolkit, 'deployable-chain');
  return toolkit.deploy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS }, ...options });
}

function approvalRequests() {
  return ioHost.requestSpy.mock.calls.map(c => c[0]).filter(m => m.code === 'CDK_TOOLKIT_I5060');
}

describe('deploy through a deployment engine', () => {
  test('prepares, asks for approval with the engine-rendered change, executes, in dependency order', async () => {
    const result = await deploy({ rollback: false });

    expect(engine.calls).toEqual([
      'prepare network', 'execute network',
      'prepare App', 'execute App',
    ]);
    const requests = approvalRequests();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(expect.objectContaining({
      message: expect.stringContaining('plan for network'),
      data: expect.objectContaining({
        permissionChangeType: 'none',
        destructiveChanges: [],
        templateDiffs: {},
        motivation: 'Stack includes updates',
      }),
    }));
    expect(result.stacks).toEqual([
      expect.objectContaining({ stackName: 'network', engine: 'fake', outputs: { Out: 'network-value' }, environment: { account: '123456789012', region: 'us-east-1' } }),
      expect.objectContaining({ stackName: 'App', engine: 'fake', outputs: { Out: 'App-value' }, environment: { account: '123456789012', region: 'eu-west-1' } }),
    ]);
  });

  test('engine progress uses the engine progress code', async () => {
    await deploy({ rollback: false });

    expect(ioHost.notifySpy).toHaveBeenCalledWith(expect.objectContaining({
      code: 'CDK_TOOLKIT_I5600',
      message: 'App: applying App',
      data: { engine: 'fake', stackName: 'App', hierarchicalId: 'App', event: { message: 'applying App', status: 'progress' } },
    }));
  });

  test('a declined approval discards the prepared change and deploys nothing', async () => {
    ioHost.requestSpy.mockResolvedValue(false);

    await expect(deploy({ rollback: false })).rejects.toThrow('Deployment cancelled');
    expect(engine.calls).toEqual(['prepare network', 'discard network']);
  });

  test('an approval that cannot be asked discards the prepared change and deploys nothing', async () => {
    ioHost.requestSpy.mockRejectedValue(Object.assign(new Error('no terminal'), { name: 'TtyNotAttached' }));

    await expect(deploy({ rollback: false })).rejects.toThrow('no terminal');
    expect(engine.calls).toEqual(['prepare network', 'discard network']);
  });

  test('a no-op change skips approval and execution and reports the current outputs', async () => {
    engine.changes.network = { noOp: true };
    engine.deployedOutputs.network = { VpcId: 'vpc-1' };

    const result = await deploy({ rollback: false });

    expect(engine.calls).toEqual(['prepare network', 'discard network', 'outputs network', 'prepare App', 'execute App']);
    expect(approvalRequests().map(r => r.message)).toEqual([expect.stringContaining('plan for App')]);
    expect(result.stacks[0].outputs).toEqual({ VpcId: 'vpc-1' });
    ioHost.expectMessage({ containing: 'Network (network) (no changes)' });
  });

  test('destructive changes and an unknown permission classification reach the approval request fail-safe', async () => {
    engine.changes.network = { permissionChange: 'who-knows', destructive: [{ address: 'aws_vpc.main', action: 'replace' }] };

    await deploy({ rollback: false });

    expect(approvalRequests()[0].data).toEqual(expect.objectContaining({
      permissionChangeType: 'broadening',
      motivation: 'Stack includes security-sensitive updates',
      destructiveChanges: [expect.objectContaining({ stackName: 'network', logicalId: 'aws_vpc.main', impact: 'WILL_REPLACE' })],
    }));
  });

  test('outputs are printed like CloudFormation outputs and written to the outputs file', async () => {
    const outputsFile = path.join(projectDirectory, 'outputs.json');

    await deploy({ rollback: false, outputsFile });

    ioHost.expectMessage({ containing: 'Outputs:' });
    ioHost.expectMessage({ containing: 'network-value' });
    expect(fs.readJsonSync(outputsFile)).toEqual({
      network: { Out: 'network-value' },
      App: { Out: 'App-value' },
    });
  });

  test('a failed engine operation stops the deployment before dependent stacks', async () => {
    const outputsFile = path.join(projectDirectory, 'outputs.json');
    engine.executeResults.network = { type: 'partial-apply', message: 'boom halfway' };

    const error = await deploy({ rollback: false, outputsFile }).catch(e => e);
    expect(error).toMatchObject({ name: 'EnginePartialApply', message: expect.stringMatching(/network.*failed.*boom halfway/) });
    // the message is the whole report: no cause that would repeat it
    expect(error.cause).toBeUndefined();
    expect(engine.calls).toEqual(['prepare network', 'execute network']);
    expect(fs.readJsonSync(outputsFile)).toEqual({});
  });

  test('an error thrown by the engine stays the cause of the deploy failure', async () => {
    const thrown = new Error('plugin crashed');
    jest.spyOn(engine, 'execute').mockRejectedValue(thrown);

    const error = await deploy({ rollback: false }).catch(e => e);
    expect(error).toMatchObject({ name: 'DeployStackFailed', message: expect.stringContaining('plugin crashed') });
    expect(error.cause).toBe(thrown);
  });

  test('a locked state is reported as such', async () => {
    engine.executeResults.network = { type: 'locked', message: 'held by someone' };

    await expect(deploy({ rollback: false })).rejects.toMatchObject({ name: 'EngineStateLocked' });
  });

  test('the engine context carries the workspace keyed on stack name, account and region, and the engine config', async () => {
    await deploy({ rollback: false });

    const network = engine.contexts.network;
    expect(network.projectDirectory).toEqual(projectDirectory);
    expect(network.workspaceDirectory).toEqual(path.join(projectDirectory, '.cdk-engine', 'fake', '123456789012', 'us-east-1', 'network'));
    expect(engine.contexts.App.workspaceDirectory).toEqual(path.join(projectDirectory, '.cdk-engine', 'fake', '123456789012', 'eu-west-1', 'App'));
    expect(network.engineConfig).toEqual({ binary: 'fake-bin' });
    expect(engine.stacks.network).toEqual(expect.objectContaining({
      id: 'Network',
      engine: 'fake',
      entry: 'stacks/Network',
      entryPath: expect.stringMatching(/deployable-chain[/\\]cdk\.out[/\\]stacks[/\\]Network$/),
      engineProperties: { flavour: 'test' },
    }));
  });

  test('an unregistered engine id fails before any work', async () => {
    const other = new Toolkit({ ioHost });
    const cx = await cdkOutFixture(other, 'deployable-chain');

    await expect(other.deploy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } }))
      .rejects.toMatchObject({ name: 'NoDeploymentEngine', message: expect.stringContaining("needs deployment engine 'fake'") });
    expect(engine.calls).toEqual([]);
  });
});

describe('CloudFormation-only options on engine stacks', () => {
  test('an implicit rollback default gives a notice per stack', async () => {
    await deploy();

    ioHost.expectMessage({ containing: 'network): the engine does not roll back' });
    ioHost.expectMessage({ containing: 'App: the engine does not roll back' });
  });

  test('no rollback notice for an engine that rolls back', async () => {
    engine.rollback = true;
    await deploy();

    expect(ioHost.messages.map(m => m.message)).not.toContainEqual(expect.stringContaining('does not roll back'));
  });

  test.each([
    ['explicit rollback', { rollback: true }],
    ['hotswap without fallback', { deploymentMethod: { method: 'hotswap' } }],
    ['prepare-change-set', { deploymentMethod: { method: 'change-set', execute: false } }],
    ['execute-change-set', { deploymentMethod: { method: 'execute-change-set', changeSetName: 'x' } }],
    ['role ARN', { roleArn: 'arn:aws:iam::123456789012:role/x' }],
    ['notification ARNs', { notificationArns: ['arn:aws:sns:us-east-1:123456789012:t'] }],
    ['rollback triggers', { rollbackConfiguration: { triggers: [] } }],
    ['express', { express: true }],
    ['tags without engine support', { tags: [{ Key: 'a', Value: 'b' }] }],
  ])('%s is refused before any work', async (_name, options: any) => {
    await expect(deploy({ rollback: false, ...options })).rejects.toMatchObject({ name: 'UnsupportedEngineOption' });
    expect(engine.calls).toEqual([]);
  });

  test('hotswap with a fallback does a full engine deployment with a notice', async () => {
    await deploy({ rollback: false, deploymentMethod: { method: 'hotswap', fallback: { method: 'change-set' } } });

    expect(engine.calls).toContain('execute App');
    ioHost.expectMessage({ containing: 'cannot hotswap; doing a full deployment' });
  });

  test('the direct method deploys through the engine', async () => {
    await deploy({ rollback: false, deploymentMethod: { method: 'direct' } });

    expect(engine.calls).toContain('execute App');
  });
});

describe('assets of engine stacks', () => {
  let published: Set<string>;
  let assetStacks: Record<string, unknown>;

  beforeEach(() => {
    published = new Set();
    assetStacks = {};
    jest.spyOn(deployments.Deployments.prototype, 'isSingleAssetPublished').mockImplementation(async (_m, asset) => published.has(asset.id.assetId));
    jest.spyOn(deployments.Deployments.prototype, 'buildSingleAsset').mockImplementation(async (_a, _m, asset, options) => {
      engine.calls.push(`build ${asset.id.assetId}`);
      assetStacks[asset.id.assetId] = options.stack;
    });
    jest.spyOn(deployments.Deployments.prototype, 'publishSingleAsset').mockImplementation(async (_m, asset, options) => {
      engine.calls.push(`publish ${asset.id.assetId}${options.forcePublish ? ' (forced)' : ''}`);
    });
  });

  async function deployAssets(options: Parameters<Toolkit['deploy']>[1] = {}) {
    const cx = await cdkOutFixture(toolkit, 'deployable-assets');
    return toolkit.deploy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS }, rollback: false, ...options });
  }

  function before(first: string, second: string) {
    expect(engine.calls).toContain(first);
    expect(engine.calls).toContain(second);
    expect(engine.calls.indexOf(first)).toBeLessThan(engine.calls.indexOf(second));
  }

  test('assets are built and published before the engine prepares their stack, with --all in dependency order', async () => {
    await deployAssets();

    for (const asset of ['netcode', 'netimage']) {
      before(`build ${asset}`, `publish ${asset}`);
      before(`publish ${asset}`, 'prepare network');
    }
    before('build appcode', 'publish appcode');
    before('publish appcode', 'prepare App');
    before('execute network', 'prepare App');
    expect(engine.calls.filter(c => c.startsWith('execute'))).toEqual(['execute network', 'execute App']);
  });

  test('assets are built and published for the deployable that owns them', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-assets');
    await toolkit.deploy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS }, rollback: false });

    expect(assetStacks.netcode).toMatchObject({ id: 'Network', stackName: 'network', engine: 'fake' });
    expect(assetStacks.appcode).toMatchObject({ id: 'App', engine: 'fake' });
  });

  test('assets already published are neither built nor published', async () => {
    published.add('netcode');
    published.add('appcode');

    await deployAssets();

    expect(engine.calls.filter(c => /^(build|publish) /.test(c)).sort()).toEqual(['build netimage', 'publish netimage']);
    expect(engine.calls).toContain('execute App');
  });

  test('forced asset publishing publishes assets that are already in place', async () => {
    published.add('netcode');

    await deployAssets({ forceAssetPublishing: true });

    expect(engine.calls).toContain('publish netcode (forced)');
    expect(deployments.Deployments.prototype.isSingleAssetPublished).not.toHaveBeenCalled();
  });

  test('a failed publish stops the stack and its dependants before the engine runs', async () => {
    jest.spyOn(deployments.Deployments.prototype, 'publishSingleAsset').mockImplementation(async (_m, asset) => {
      engine.calls.push(`publish ${asset.id.assetId}`);
      if (asset.id.assetId === 'netimage') {
        throw new Error('push denied');
      }
    });

    await expect(deployAssets()).rejects.toThrow(/push denied/);

    expect(engine.calls.filter(c => /^(prepare|execute) /.test(c))).toEqual([]);
  });

  test('a failed publish stops the stack that owns the asset', async () => {
    jest.spyOn(deployments.Deployments.prototype, 'publishSingleAsset').mockImplementation(async (_m, asset) => {
      engine.calls.push(`publish ${asset.id.assetId}`);
      if (asset.id.assetId === 'appcode') {
        throw new Error('upload denied');
      }
    });

    await expect(deployAssets()).rejects.toThrow(/upload denied/);

    expect(engine.calls).not.toContain('prepare App');
  });

  test('publish-assets publishes the assets of engine stacks without deploying them', async () => {
    const pluginHost = new PluginHost();
    pluginHost.registerDeploymentEngineAlpha(engine);
    const assetToolkit = new Toolkit({ ioHost, pluginHost, unstableFeatures: ['publish-assets'] });
    const cx = await cdkOutFixture(assetToolkit, 'deployable-assets');

    const result = await assetToolkit.publishAssets(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } });

    expect(result.publishedAssets.map(a => a.id.assetId).sort()).toEqual(['appcode', 'netcode', 'netimage']);
    expect(engine.calls.filter(c => /^(prepare|execute) /.test(c))).toEqual([]);
  });
});

describe('destroy through a deployment engine', () => {
  test('asks once, then destroys in reverse dependency order', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-chain');

    const result = await toolkit.destroy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } });

    expect(ioHost.requestSpy.mock.calls.map(c => c[0].code)).toEqual(['CDK_TOOLKIT_I7010']);
    expect(engine.calls).toEqual(['destroy App', 'destroy network']);
    expect(engine.contexts.network.workspaceDirectory).toEqual(path.join(projectDirectory, '.cdk-engine', 'fake', '123456789012', 'us-east-1', 'network'));
    expect(result.stacks).toEqual([
      expect.objectContaining({ stackName: 'App', stackExisted: true }),
      expect.objectContaining({ stackName: 'network', stackExisted: true }),
    ]);
    ioHost.expectMessage({ containing: 'destroyed' });
  });

  test('a declined confirmation destroys nothing', async () => {
    ioHost.requestSpy.mockResolvedValue(false);
    const cx = await cdkOutFixture(toolkit, 'deployable-chain');

    await toolkit.destroy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } });

    expect(engine.calls).toEqual([]);
  });

  test('a failed destroy is reported and stops the dependencies', async () => {
    engine.destroy = async (stack) => {
      engine.calls.push(`destroy ${stack.stackName}`);
      return { type: 'failed', message: 'nope' };
    };
    const cx = await cdkOutFixture(toolkit, 'deployable-chain');

    await expect(toolkit.destroy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } })).rejects.toThrow(/nope/);
    expect(engine.calls).toEqual(['destroy App']);
    expect(ioHost.notifySpy).toHaveBeenCalledWith(expect.objectContaining({ code: 'CDK_TOOLKIT_E7900' }));
  });
});

describe('registerDeploymentEngineAlpha', () => {
  test('rejects objects that are not engines', () => {
    expect(() => new PluginHost().registerDeploymentEngineAlpha({ engineIds: ['x'] } as any)).toThrow(/does not look like a deployment engine/);
    expect(() => new PluginHost().registerDeploymentEngineAlpha(Object.assign(Object.create(FakeEngine.prototype), { engineIds: [] }))).toThrow(/does not look like/);
  });

  test('rejects a second engine for the same id', () => {
    const host = new PluginHost();
    host.registerDeploymentEngineAlpha(new FakeEngine());
    expect(() => host.registerDeploymentEngineAlpha(new FakeEngine())).toThrow(/already registered for engine id 'fake'/);
  });
});
