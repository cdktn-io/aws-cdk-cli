import * as path from 'path';
import type * as cxschema from '@aws-cdk/cloud-assembly-schema';
import { CloudArtifact } from '../cloud-artifact';
import type { CloudAssembly } from '../cloud-assembly';
import { CloudFormationStackArtifact } from './cloudformation-artifact';
import type { Environment } from '../environment';
import { EnvironmentUtils } from '../environment';
import type { MetadataEntryResult, SynthesisMessage } from '../metadata';
import { CloudAssemblyError } from '../private/error';

const DEPLOYABLE_ARTIFACT_SYM = Symbol.for('@aws-cdk/cx-api.DeployableArtifact');

/**
 * An artifact that the toolkit selects, orders and deploys as a stack.
 *
 * Implemented by `CloudFormationStackArtifact` and by `DeployableArtifact`.
 * It holds only what selection, ordering, listing and environment resolution
 * need; deployment-specific data lives on the implementing classes.
 */
export interface IDeployableArtifact {
  /**
   * The artifact id in its assembly
   */
  readonly id: string;

  /**
   * Where the artifact is in the tree of nested assemblies
   */
  readonly hierarchicalId: string;

  /**
   * A string that represents this stack in user interfaces
   */
  readonly displayName: string;

  /**
   * The name of the deployed stack, its identity in its environment
   */
  readonly stackName: string;

  /**
   * The environment into which to deploy this artifact
   */
  readonly environment: Environment;

  /**
   * Tags to apply to the stack
   */
  readonly tags: { [id: string]: string };

  /**
   * The assembly this artifact belongs to
   */
  readonly assembly: CloudAssembly;

  /**
   * The artifact's manifest entry
   */
  readonly manifest: cxschema.ArtifactManifest;

  /**
   * The artifacts this artifact depends on
   */
  readonly dependencies: CloudArtifact[];

  /**
   * Messages extracted from the artifact's metadata
   */
  readonly messages: SynthesisMessage[];

  /**
   * The metadata of this artifact
   */
  readonly metadata: Record<string, cxschema.MetadataEntry[]>;

  /**
   * The role that needs to be assumed to deploy the stack
   */
  readonly assumeRoleArn?: string;

  /**
   * External ID to use when assuming the deploy role
   */
  readonly assumeRoleExternalId?: string;

  /**
   * Additional options to pass to STS when assuming the deploy role
   */
  readonly assumeRoleAdditionalOptions?: { [key: string]: any };

  /**
   * The role to use to look up values from the target AWS account
   */
  readonly lookupRole?: cxschema.BootstrapRole;

  /**
   * All the metadata entries of a specific type in this artifact
   */
  findMetadataByType(type: string): MetadataEntryResult[];
}

/**
 * A stack deployed by a deployment engine other than AWS CloudFormation.
 *
 * The toolkit never looks inside `entry` or `engineProperties`; it passes them
 * to the engine registered for `engine`.
 */
export class DeployableArtifact extends CloudArtifact implements IDeployableArtifact {
  /**
   * Checks if `art` is an instance of this class.
   *
   * Use this method instead of `instanceof` to detect `DeployableArtifact`
   * instances across multiple copies of this library.
   */
  public static isDeployableArtifact(art: any): art is DeployableArtifact {
    return art && typeof art === 'object' && DEPLOYABLE_ARTIFACT_SYM in art;
  }

  /**
   * Identifier of the deployment engine that deploys this artifact
   */
  public readonly engine: string;

  /**
   * The engine's input, relative to the assembly root
   */
  public readonly entry: string;

  /**
   * Engine-owned properties, never interpreted by the toolkit
   */
  public readonly engineProperties: { [key: string]: any };

  public readonly stackName: string;
  public readonly displayName: string;
  public readonly environment: Environment;
  public readonly tags: { [id: string]: string };
  public readonly assumeRoleArn?: string;
  public readonly assumeRoleExternalId?: string;
  public readonly assumeRoleAdditionalOptions?: { [key: string]: any };
  public readonly lookupRole?: cxschema.BootstrapRole;

  constructor(assembly: CloudAssembly, artifactId: string, artifact: cxschema.ArtifactManifest) {
    super(assembly, artifactId, artifact);

    const properties = (this.manifest.properties || {}) as Partial<cxschema.DeployableProperties>;
    if (!properties.engine) {
      throw new CloudAssemblyError(`Invalid deployable artifact '${artifactId}'. Missing "engine" property in cloud assembly manifest`);
    }
    if (!properties.entry) {
      throw new CloudAssemblyError(`Invalid deployable artifact '${artifactId}'. Missing "entry" property in cloud assembly manifest`);
    }
    if (!artifact.environment) {
      throw new CloudAssemblyError(`Invalid deployable artifact '${artifactId}'. Missing environment`);
    }

    this.engine = properties.engine;
    this.entry = properties.entry;
    this.engineProperties = properties.engineProperties ?? {};
    this.environment = EnvironmentUtils.parse(artifact.environment);
    this.tags = properties.tags ?? {};
    this.assumeRoleArn = properties.assumeRoleArn;
    this.assumeRoleExternalId = properties.assumeRoleExternalId;
    this.assumeRoleAdditionalOptions = properties.assumeRoleAdditionalOptions;
    this.lookupRole = properties.lookupRole;

    this.stackName = properties.stackName || artifactId;
    this.displayName = this.stackName === artifactId
      ? this.hierarchicalId
      : `${this.hierarchicalId} (${this.stackName})`;
  }

  /**
   * Full path to the engine's input
   */
  public get entryFullPath(): string {
    return path.join(this.assembly.directory, this.entry);
  }
}

Object.defineProperty(DeployableArtifact.prototype, DEPLOYABLE_ARTIFACT_SYM, {
  value: true,
  enumerable: false,
  writable: false,
});

/**
 * Whether `art` is a deployable artifact: a CloudFormation stack or a `DeployableArtifact`
 */
export function isDeployable(art: any): art is CloudFormationStackArtifact | DeployableArtifact {
  return CloudFormationStackArtifact.isCloudFormationStackArtifact(art) || DeployableArtifact.isDeployableArtifact(art);
}
