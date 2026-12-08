import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AssemblyManifest } from '../lib';
import { ArtifactType, Manifest } from '../lib';

process.env.TESTING_CDK = '1';

function writeManifest(manifest: any): string {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-deployable-tests'));
  const manifestFile = path.join(outdir, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  return manifestFile;
}

function deployableManifest(properties: any): any {
  return {
    version: Manifest.version(),
    artifacts: {
      TfStack: {
        type: 'cdk:deployable',
        environment: 'aws://123456789012/us-east-1',
        properties,
      },
    },
  };
}

test('the deployable artifact type has the expected value', () => {
  expect(ArtifactType.DEPLOYABLE).toEqual('cdk:deployable');
});

test('a deployable artifact with engine, entry and an engine properties bag validates', () => {
  const manifestFile = writeManifest(deployableManifest({
    engine: 'terraform',
    entry: 'terraform/stacks/TfStack',
    engineProperties: {
      requiredVersion: '>= 1.6',
      backend: { type: 'local', nested: [1, 2, { deep: true }] },
    },
    stackName: 'tf-stack',
    tags: { team: 'platform' },
    assumeRoleArn: 'arn:aws:iam::123456789012:role/deploy',
    lookupRole: { arn: 'arn:aws:iam::123456789012:role/lookup' },
  }));

  const loaded = Manifest.loadAssemblyManifest(manifestFile);

  expect(loaded.artifacts?.TfStack.type).toEqual(ArtifactType.DEPLOYABLE);
  expect(loaded.artifacts?.TfStack.properties).toMatchObject({
    engine: 'terraform',
    engineProperties: { backend: { nested: [1, 2, { deep: true }] } },
  });
});

test('a deployable artifact without engine fails validation', () => {
  const manifestFile = writeManifest(deployableManifest({ entry: 'terraform/stacks/TfStack' }));

  expect(() => Manifest.loadAssemblyManifest(manifestFile)).toThrow(/Invalid assembly manifest/);
});

test('a deployable artifact without entry fails validation', () => {
  const manifestFile = writeManifest(deployableManifest({ engine: 'terraform' }));

  expect(() => Manifest.loadAssemblyManifest(manifestFile)).toThrow(/Invalid assembly manifest/);
});

test('extra deployable properties are not rejected, like for every other artifact type', () => {
  // The generated schema does not close property objects; engine data still belongs in engineProperties
  const manifestFile = writeManifest(deployableManifest({
    engine: 'terraform',
    entry: 'terraform/stacks/TfStack',
    requiredVersion: '>= 1.6',
  }));

  expect(() => Manifest.loadAssemblyManifest(manifestFile)).not.toThrow();
});

test('a deployable artifact round-trips through saveAssemblyManifest', () => {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-deployable-tests'));
  const manifestFile = path.join(outdir, 'manifest.json');
  const manifest: AssemblyManifest = {
    version: Manifest.version(),
    artifacts: {
      TfStack: {
        type: ArtifactType.DEPLOYABLE,
        environment: 'aws://123456789012/us-east-1',
        properties: { engine: 'terraform', entry: 'terraform/stacks/TfStack', engineProperties: { a: 1 } },
        dependencies: ['Other'],
      },
      Other: {
        type: ArtifactType.DEPLOYABLE,
        environment: 'aws://123456789012/us-east-1',
        properties: { engine: 'terraform', entry: 'terraform/stacks/Other' },
      },
    },
  };

  Manifest.saveAssemblyManifest(manifest, manifestFile);

  expect(Manifest.loadAssemblyManifest(manifestFile).artifacts).toEqual(manifest.artifacts);
});
