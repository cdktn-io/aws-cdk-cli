import * as path from 'path';
import * as cxschema from '@aws-cdk/cloud-assembly-schema';
import type { IDeployableArtifact } from '../lib';
import { CloudArtifact, CloudAssembly, CloudFormationStackArtifact, DeployableArtifact, isDeployable } from '../lib';

const FIXTURES = path.join(__dirname, 'fixtures');

process.env.TESTING_CDK = '1';

test('the factory creates a DeployableArtifact for the cdk:deployable type', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable'));

  const artifact = CloudArtifact.fromManifest(assembly, 'Direct', {
    type: cxschema.ArtifactType.DEPLOYABLE,
    environment: 'aws://123456789012/us-east-1',
    properties: { engine: 'x-acme', entry: 'acme/Direct' },
  });

  expect(artifact).toBeInstanceOf(DeployableArtifact);
  expect(DeployableArtifact.isDeployableArtifact(artifact)).toBe(true);
  expect(CloudFormationStackArtifact.isCloudFormationStackArtifact(artifact)).toBe(false);
});

test('a deployable artifact exposes engine, entry, engine properties and the stack fields', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable'));

  expect(assembly.artifacts).toHaveLength(1);
  const art = assembly.getDeployableArtifact('TfStack');
  expect(DeployableArtifact.isDeployableArtifact(art)).toBe(true);
  const deployable = art as DeployableArtifact;

  expect(deployable.engine).toEqual('terraform');
  expect(deployable.entry).toEqual('terraform/stacks/TfStack');
  expect(deployable.entryFullPath).toEqual(path.join(FIXTURES, 'deployable', 'terraform/stacks/TfStack'));
  expect(deployable.engineProperties).toEqual({ requiredVersion: '>= 1.6', backend: { type: 'local' } });
  expect(deployable.stackName).toEqual('TfStack');
  expect(deployable.displayName).toEqual('TfStack');
  expect(deployable.hierarchicalId).toEqual('TfStack');
  expect(deployable.environment).toEqual({ account: '123456789012', region: 'us-east-1', name: 'aws://123456789012/us-east-1' });
  expect(deployable.tags).toEqual({ team: 'platform' });
  expect(deployable.dependencies).toEqual([]);
  expect(deployable.messages).toEqual([]);
});

test('an explicit stackName shows in the display name, like for CloudFormation stacks', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  const network = assembly.getDeployableArtifact('TfNetwork');
  expect(network.stackName).toEqual('network');
  expect(network.displayName).toEqual('TfNetwork (network)');
});

test('engine properties default to an empty bag', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  expect((assembly.getDeployableArtifact('TfApp') as DeployableArtifact).engineProperties).toEqual({});
});

test('stacks keep their CloudFormation-only meaning; deployables add the other engines', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  expect(assembly.stacks.map(s => s.id)).toEqual(['CfnStack']);
  expect(assembly.stacksRecursively.map(s => s.id)).toEqual(['CfnStack']);
  expect(assembly.deployables.map(s => s.id)).toEqual(['CfnStack', 'TfNetwork', 'TfApp']);
  expect(assembly.deployablesRecursively.map(s => s.hierarchicalId)).toEqual(['CfnStack', 'TfNetwork', 'TfApp', 'Stage/TfStaged']);
});

test('deployables of a CloudFormation-only assembly equal its stacks', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'nested-assemblies'));

  expect(assembly.deployables).toEqual(assembly.stacks);
  expect(assembly.deployablesRecursively).toEqual(assembly.stacksRecursively);
});

test('dependencies between deployables and CloudFormation stacks resolve', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  const app = assembly.getDeployableArtifact('TfApp');
  expect(app.dependencies.map(d => d.id)).toEqual(['TfNetwork', 'CfnStack']);
  // topological order puts dependencies first
  const ids = assembly.artifacts.map(a => a.id);
  expect(ids.indexOf('TfNetwork')).toBeLessThan(ids.indexOf('TfApp'));
  expect(ids.indexOf('CfnStack')).toBeLessThan(ids.indexOf('TfApp'));
});

test('getStackArtifact stays CloudFormation-only', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  expect(assembly.getStackArtifact('CfnStack').id).toEqual('CfnStack');
  expect(() => assembly.getStackArtifact('TfApp')).toThrow(/Unable to find artifact with id "TfApp"/);
  expect(assembly.getDeployableArtifact('CfnStack')).toBe(assembly.getStackArtifact('CfnStack'));
  expect(() => assembly.getDeployableArtifact('Nope')).toThrow(/Unable to find artifact with id "Nope"/);
});

test('isDeployable accepts both kinds of deployable and nothing else', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  expect(assembly.artifacts.filter(isDeployable).map(a => a.id)).toEqual(['CfnStack', 'TfNetwork', 'TfApp']);
  expect(isDeployable(undefined)).toBeFalsy();
  expect(isDeployable({})).toBeFalsy();
});

test('a CloudFormation stack is an IDeployableArtifact', () => {
  const assembly = new CloudAssembly(path.join(FIXTURES, 'deployable-mixed'));

  const stack: IDeployableArtifact = assembly.getStackArtifact('CfnStack');
  expect(stack.displayName).toEqual('CfnStack');
});

test('a deployable artifact without engine fails schema validation', () => {
  expect(() => new CloudAssembly(path.join(FIXTURES, 'invalid-deployable-no-engine'), { validateSchema: true }))
    .toThrow(/Invalid assembly manifest/);
});

test('a deployable artifact without engine is rejected by the artifact class when schema validation is off', () => {
  expect(() => new CloudAssembly(path.join(FIXTURES, 'invalid-deployable-no-engine'), { validateSchema: false }))
    .toThrow(/Invalid deployable artifact 'TfStack'. Missing "engine" property/);
});
