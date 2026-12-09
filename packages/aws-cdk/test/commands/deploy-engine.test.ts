import * as os from 'node:os';
import * as path from 'node:path';
import * as cxapi from '@aws-cdk/cloud-assembly-api';
import { RequireApproval } from '@aws-cdk/cloud-assembly-schema';
import { Toolkit } from '@aws-cdk/toolkit-lib';
import * as fs from 'fs-extra';
import { Deployments, selectAllTopLevel, selectExact } from '../../lib/api';
import { PluginHost } from '../../lib/api/plugin';
import { asIoHelper, IO } from '../../lib/api-private';
import { CdkToolkit } from '../../lib/cli/cdk-toolkit';
import { CliIoHost } from '../../lib/cli/io-host';
import { Configuration } from '../../lib/cli/user-configuration';
import { CloudExecutable } from '../../lib/cxapp';
import { instanceMockFrom } from '../_helpers';
import { MockSdkProvider } from '../_helpers/mock-sdk';

// A real plugin file, loaded the way `--plugin` loads it, with a file-backed engine for engine id 'file'
const FIXTURE = path.join(__dirname, '..', '_fixtures', 'deployment-engine');

let workDir: string;
let assemblyDir: string;
let ioHost: CliIoHost;
let cloudFormation: jest.Mocked<Deployments>;
let toolkit: CdkToolkit;

beforeEach(async () => {
  jest.resetAllMocks();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-engine'));
  assemblyDir = path.join(workDir, 'cdk.out');
  fs.copySync(path.join(FIXTURE, 'assembly'), assemblyDir);

  ioHost = CliIoHost.instance();
  ioHost.isCI = false;
  ioHost.isTTY = false;
  ioHost.currentAction = 'deploy';

  const pluginHost = new PluginHost();
  await pluginHost.load(path.join(FIXTURE, 'plugin.js'));

  const ioHelper = asIoHelper(ioHost, 'deploy');
  const configuration = await Configuration.fromArgs(ioHelper);
  const sdkProvider = new MockSdkProvider();
  const cloudExecutable = new CloudExecutable({
    configuration,
    sdkProvider,
    ioHelper,
    synthesizer: async () => new cxapi.CloudAssembly(assemblyDir),
  });
  cloudFormation = instanceMockFrom(Deployments);
  toolkit = new CdkToolkit({
    ioHost,
    cloudExecutable,
    configuration,
    sdkProvider,
    deployments: cloudFormation,
    pluginHost,
    projectDirectory: workDir,
  });
});

afterEach(() => {
  fs.removeSync(workDir);
});

function state(stackName: string) {
  const file = path.join(workDir, '.cdk-engine', 'file', '123456789012', 'us-east-1', stackName, 'state.json');
  return fs.existsSync(file) ? fs.readJsonSync(file) : undefined;
}

describe('cdk deploy of deployment engine stacks', () => {
  test('the plugin file registers its engine on the plugin host', async () => {
    const host = new PluginHost();
    await host.load(path.join(FIXTURE, 'plugin.js'));

    expect(Object.keys(host.deploymentEngines)).toEqual(['file']);
  });

  test('--require-approval never deploys both stacks in order and writes the outputs file', async () => {
    const outputsFile = path.join(workDir, 'outputs.json');

    await toolkit.deploy({
      selector: selectAllTopLevel(),
      requireApproval: RequireApproval.NEVER,
      rollback: false,
      outputsFile,
    });

    expect(state('network').resources).toEqual({ vpc: expect.anything() });
    expect(Object.keys(state('App').resources)).toEqual(['role', 'db']);
    expect(fs.readJsonSync(outputsFile)).toEqual({
      network: { VpcId: 'vpc-1234' },
      App: { Endpoint: 'db.example.com' },
    });
    expect(cloudFormation.deployStack).not.toHaveBeenCalled();
    expect(cloudFormation.prepareStack).not.toHaveBeenCalled();
  });

  test('--force also forces asset publishing for engine stacks', async () => {
    const deploy = jest.spyOn(Toolkit.prototype, 'deploy').mockResolvedValue({ stacks: [] });

    await toolkit.deploy({ selector: selectAllTopLevel(), force: true, rollback: false });

    expect(deploy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ forceDeployment: true, forceAssetPublishing: true }));
    deploy.mockRestore();
  });

  test('--require-approval any-change asks with the engine-rendered change', async () => {
    const questions: string[] = [];
    ioHost.respondOnce(IO.CDK_TOOLKIT_I5060, true, false);
    using _listener = ioHost.once(IO.CDK_TOOLKIT_I5060, (msg) => {
      questions.push(msg.message);
    });

    await toolkit.deploy({
      selector: selectExact('Network'),
      requireApproval: RequireApproval.ANYCHANGE,
      rollback: false,
    });

    expect(state('network')).toBeDefined();
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('+ vpc (ec2.vpc)');
  });

  test('--require-approval any-change declined deploys nothing', async () => {
    ioHost.respondOnce(IO.CDK_TOOLKIT_I5060, false);

    await expect(toolkit.deploy({
      selector: selectExact('Network'),
      requireApproval: RequireApproval.ANYCHANGE,
      rollback: false,
    })).rejects.toThrow(/Deployment cancelled/);

    expect(state('network')).toBeUndefined();
  });

  test('--require-approval broadening (the default) prompts only for broadening changes', async () => {
    // The Network change has no permission changes: no prompt
    await toolkit.deploy({ selector: selectExact('Network'), rollback: false });
    expect(state('network')).toBeDefined();

    // The App change creates an IAM role: the prompt cannot be shown without a terminal
    await expect(toolkit.deploy({ selector: selectExact('App'), rollback: false }))
      .rejects.toThrow(/terminal \(TTY\) is not attached/);
    expect(state('App')).toBeUndefined();
  });

  test('the change shown for approval has sensitive values redacted', async () => {
    const questions: string[] = [];
    using _responder = ioHost.respond(IO.CDK_TOOLKIT_I5060, true, false);
    using _listener = ioHost.on(IO.CDK_TOOLKIT_I5060, (msg) => {
      questions.push(msg.message);
    });

    await toolkit.deploy({ selector: selectAllTopLevel(), requireApproval: RequireApproval.ANYCHANGE, rollback: false });

    expect(questions.join('\n')).toContain('"secret":"(sensitive)"');
    expect(questions.join('\n')).not.toContain('hunter2');
  });

  test('a failing engine stops before the dependent stack and keeps what it wrote', async () => {
    const engineToolkit = await toolkitWithEngineConfig({ file: { failOn: 'db' } });

    await expect(engineToolkit.deploy({ selector: selectExact('App'), requireApproval: RequireApproval.NEVER, rollback: false }))
      .rejects.toThrow(/App failed: EnginePartialApply: deploy of 'App' failed after making changes/);
    expect(Object.keys(state('App').resources)).toEqual(['role']);
  });
});

describe('cdk destroy of deployment engine stacks', () => {
  test('destroys in reverse order through the engine', async () => {
    await toolkit.deploy({ selector: selectAllTopLevel(), requireApproval: RequireApproval.NEVER, rollback: false });

    await toolkit.destroy({ selector: selectAllTopLevel(), force: true });

    expect(state('network')).toBeUndefined();
    expect(state('App')).toBeUndefined();
    expect(cloudFormation.destroyStack).not.toHaveBeenCalled();
  });
});

async function toolkitWithEngineConfig(engines: Record<string, unknown>): Promise<CdkToolkit> {
  const pluginHost = new PluginHost();
  await pluginHost.load(path.join(FIXTURE, 'plugin.js'));
  const ioHelper = asIoHelper(ioHost, 'deploy');
  const configuration = await Configuration.fromArgs(ioHelper);
  configuration.settings.set(['engines'], engines);
  const sdkProvider = new MockSdkProvider();
  return new CdkToolkit({
    ioHost,
    cloudExecutable: new CloudExecutable({ configuration, sdkProvider, ioHelper, synthesizer: async () => new cxapi.CloudAssembly(assemblyDir) }),
    configuration,
    sdkProvider,
    deployments: cloudFormation,
    pluginHost,
    projectDirectory: workDir,
  });
}
