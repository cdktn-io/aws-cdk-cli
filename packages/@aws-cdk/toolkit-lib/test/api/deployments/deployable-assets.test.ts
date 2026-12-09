import * as path from 'node:path';
import { AssetManifest } from '@aws-cdk/cdk-assets-lib';
import * as cxapi from '@aws-cdk/cloud-assembly-api';
import { ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand } from '@aws-sdk/client-sts';
import { Deployments } from '../../../lib/api/deployments';
import {
  MockSdkProvider,
  mockS3Client,
  mockSSMClient,
  mockSTSClient,
  restoreSdkMocksToDefault,
  setDefaultSTSMocks,
} from '../../_helpers/mock-sdk';
import { TestIoHost } from '../../_helpers/test-io-host';

const FIXTURE = path.join(__dirname, '..', '..', '_fixtures', 'deployable-assets', 'cdk.out');

let deployments: Deployments;
let assembly: cxapi.CloudAssembly;

beforeEach(() => {
  restoreSdkMocksToDefault();
  setDefaultSTSMocks();
  deployments = new Deployments({ sdkProvider: new MockSdkProvider(), ioHelper: new TestIoHost().asHelper('deploy') });
  assembly = new cxapi.CloudAssembly(FIXTURE, { skipVersionCheck: true });
});

function assetsOf(stackId: string) {
  const artifact = assembly.tryGetArtifact(`${stackId}.assets`) as cxapi.AssetManifestArtifact;
  const manifest = AssetManifest.fromFile(artifact.file);
  return { artifact, manifest, file: manifest.entries.find(e => e.type === 'file')! };
}

describe('asset publishing for a deployable artifact', () => {
  test('builds, checks and publishes a file asset in the deployable\'s environment with the caller\'s credentials', async () => {
    const stack = assembly.getDeployableArtifact('App');
    const { artifact, manifest, file } = assetsOf('App');
    mockS3Client.on(ListObjectsV2Command).resolves({ Contents: [] });

    await deployments.buildSingleAsset(artifact, manifest, file, { stack, stackName: stack.stackName });
    expect(await deployments.isSingleAssetPublished(manifest, file, { stack, stackName: stack.stackName })).toBe(false);
    await deployments.publishSingleAsset(manifest, file, { stack, stackName: stack.stackName });

    expect(mockS3Client).toHaveReceivedCommandWith(PutObjectCommand, {
      Bucket: 'cdk-hnb659fds-assets-123456789012-eu-west-1',
      Key: 'appcode.zip',
    });
    // No publishing role in the manifest and no deploy role on the artifact: no role is assumed
    expect(mockSTSClient).not.toHaveReceivedCommand(AssumeRoleCommand);
    // No bootstrap version requirement on the asset manifest: no version lookup
    expect(mockSSMClient).not.toHaveReceivedCommand(GetParameterCommand);
  });

  test('an object already in the bucket counts as published', async () => {
    const stack = assembly.getDeployableArtifact('App');
    const { manifest, file } = assetsOf('App');
    mockS3Client.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'appcode.zip' }] });

    expect(await deployments.isSingleAssetPublished(manifest, file, { stack, stackName: stack.stackName })).toBe(true);
  });
});
