import * as cxapi from '@aws-cdk/cloud-assembly-api';
import type { StackSelector } from '../../../lib/api/cloud-assembly';
import { ExpandStackSelection, StackSelectionStrategy } from '../../../lib/api/cloud-assembly';
import { asIoHelper } from '../../../lib/api/io/private';
import { WorkGraphBuilder } from '../../../lib/api/work-graph';
import { Toolkit } from '../../../lib/toolkit';
import { cdkOutFixture, TestIoHost } from '../../_helpers';

const ioHost = new TestIoHost();
const toolkit = new Toolkit({ ioHost });

beforeEach(() => {
  ioHost.notifySpy.mockClear();
  ioHost.requestSpy.mockClear();
});

async function listIds(fixture: string, stacks?: StackSelector) {
  const cx = await cdkOutFixture(toolkit, fixture);
  return (await toolkit.list(cx, { stacks })).map(s => s.id);
}

describe('selection over deployable artifacts', () => {
  test('a deployable-only app lists its stack instead of failing with NoStacksInApp', async () => {
    expect(await listIds('deployable-only')).toEqual(['TfStack']);
  });

  test('all stacks of a mixed app, in assembly order, including nested assemblies', async () => {
    expect(await listIds('deployable-mixed')).toEqual(['CfnStack', 'TfNetwork (network)', 'TfApp', 'Stage/TfStaged (Stage-TfStaged)']);
  });

  test('pattern selection matches deployables by hierarchical id', async () => {
    expect(await listIds('deployable-mixed', { patterns: ['Tf*'], strategy: StackSelectionStrategy.PATTERN_MUST_MATCH }))
      .toEqual(['TfNetwork (network)', 'TfApp']);
    expect(await listIds('deployable-mixed', { patterns: ['Stage/*'], strategy: StackSelectionStrategy.PATTERN_MUST_MATCH }))
      .toEqual(['Stage/TfStaged (Stage-TfStaged)']);
    expect(await listIds('deployable-mixed', { patterns: ['!CfnStack'], strategy: StackSelectionStrategy.PATTERN_MATCH }))
      .toEqual(['TfNetwork (network)', 'TfApp', 'Stage/TfStaged (Stage-TfStaged)']);
  });

  test('upstream expansion follows dependencies from a deployable to deployables and CloudFormation stacks', async () => {
    expect(await listIds('deployable-mixed', {
      patterns: ['TfApp'],
      strategy: StackSelectionStrategy.PATTERN_MUST_MATCH,
      expand: ExpandStackSelection.UPSTREAM,
    })).toEqual(['CfnStack', 'TfNetwork (network)', 'TfApp']);
  });

  test('downstream expansion follows dependents of a CloudFormation stack into deployables', async () => {
    expect(await listIds('deployable-mixed', {
      patterns: ['CfnStack'],
      strategy: StackSelectionStrategy.PATTERN_MUST_MATCH,
      expand: ExpandStackSelection.DOWNSTREAM,
    })).toEqual(['CfnStack', 'TfApp']);
  });

  test('single-stack and main-assembly strategies count deployables', async () => {
    expect(await listIds('deployable-only', { strategy: StackSelectionStrategy.ONLY_SINGLE })).toEqual(['TfStack']);
    expect(await listIds('deployable-mixed', { strategy: StackSelectionStrategy.MAIN_ASSEMBLY }))
      .toEqual(['CfnStack', 'TfNetwork (network)', 'TfApp']);
    await expect(listIds('deployable-mixed', { strategy: StackSelectionStrategy.ONLY_SINGLE }))
      .rejects.toThrow(/Since this app includes more than a single stack/);
  });

  test('list reports dependencies of deployables', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-mixed');
    const stacks = await toolkit.list(cx, { stacks: { patterns: ['TfApp'], strategy: StackSelectionStrategy.PATTERN_MUST_MATCH } });

    expect(stacks).toEqual([expect.objectContaining({
      id: 'TfApp',
      name: 'TfApp',
      environment: expect.objectContaining({ account: '123456789012', region: 'eu-west-1' }),
      dependencies: [
        { id: 'TfNetwork (network)', dependencies: [] },
        { id: 'CfnStack', dependencies: [] },
      ],
    })]);
  });
});

describe('the work graph over deployable artifacts', () => {
  test('deployables become stack nodes with their dependency edges', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-mixed');
    await using assembly = await cx.produce();
    const asm = new cxapi.CloudAssembly(assembly.cloudAssembly.directory);

    const graph = new WorkGraphBuilder(asIoHelper(ioHost, 'deploy'), true).build(asm.deployables);

    expect(Object.keys(graph.nodes).sort()).toEqual(['CfnStack', 'TfApp', 'TfNetwork']);
    expect(graph.nodes.TfApp.type).toEqual('stack');
    expect([...graph.nodes.TfApp.dependencies].sort()).toEqual(['CfnStack', 'TfNetwork']);
  });
});

describe('operations that cannot handle a deployable yet', () => {
  test('deploy fails with NoDeploymentEngine before doing any work', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-only');

    await expect(toolkit.deploy(cx)).rejects.toThrow(
      "stack 'TfStack' needs deployment engine 'terraform', but no deployment engine is registered for 'terraform'",
    );
    await expect(toolkit.deploy(cx)).rejects.toMatchObject({ name: 'NoDeploymentEngine' });
  });

  test('deploy of a mixed selection fails before deploying the CloudFormation stack', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-mixed');

    await expect(toolkit.deploy(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } }))
      .rejects.toMatchObject({ name: 'NoDeploymentEngine' });
    expect(ioHost.requestSpy).not.toHaveBeenCalled();
  });

  test('destroy fails with NoDeploymentEngine before the confirmation prompt', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-mixed');

    await expect(toolkit.destroy(cx, { stacks: { patterns: ['TfApp'], strategy: StackSelectionStrategy.PATTERN_MUST_MATCH } }))
      .rejects.toMatchObject({ name: 'NoDeploymentEngine' });
    expect(ioHost.requestSpy).not.toHaveBeenCalled();
  });

  test('CloudFormation-only operations refuse a deployable with UnsupportedDeployable', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-only');

    await expect(toolkit.rollback(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } }))
      .rejects.toMatchObject({ name: 'UnsupportedDeployable' });
    await expect(toolkit.drift(cx, { stacks: { strategy: StackSelectionStrategy.ALL_STACKS } }))
      .rejects.toMatchObject({ name: 'UnsupportedDeployable' });
  });

  test('synth of a single deployable does not try to print a template', async () => {
    const cx = await cdkOutFixture(toolkit, 'deployable-only');

    await toolkit.synth(cx);

    expect(ioHost.notifySpy).toHaveBeenCalledWith(expect.objectContaining({ code: 'CDK_TOOLKIT_I1902' }));
    expect(ioHost.notifySpy).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'CDK_TOOLKIT_I1901' }));
  });
});
