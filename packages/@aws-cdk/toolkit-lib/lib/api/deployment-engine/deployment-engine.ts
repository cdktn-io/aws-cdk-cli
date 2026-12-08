/**
 * Contract between the toolkit and a deployment engine.
 *
 * Every type in this file is structural: it uses only strings, booleans,
 * records and functions, so an engine plugin can implement it without
 * importing `@aws-cdk/toolkit-lib`.
 */

/**
 * How a prepared change affects IAM permissions.
 *
 * An engine that cannot classify a change must report `'broadening'`, so that
 * `--require-approval broadening` asks for approval.
 */
export type EnginePermissionChange = 'none' | 'non-broadening' | 'broadening';

/**
 * A stack that an engine deploys, as the toolkit hands it to the engine
 */
export interface EngineStack {
  /**
   * The artifact id in its assembly
   */
  readonly id: string;

  /**
   * Where the artifact is in the tree of nested assemblies
   */
  readonly hierarchicalId: string;

  /**
   * How the stack is shown to users
   */
  readonly displayName: string;

  /**
   * The stack name, which identifies the deployed stack in its environment
   */
  readonly stackName: string;

  /**
   * The engine id from the artifact
   */
  readonly engine: string;

  /**
   * The engine input, relative to the assembly directory
   */
  readonly entry: string;

  /**
   * The absolute path of the engine input. The assembly is read-only.
   */
  readonly entryPath: string;

  /**
   * The absolute path of the cloud assembly directory
   */
  readonly assemblyDirectory: string;

  /**
   * Engine-owned properties from the artifact, never interpreted by the toolkit
   */
  readonly engineProperties: Record<string, unknown>;

  /**
   * The resolved environment of the stack
   */
  readonly environment: {
    readonly account: string;
    readonly region: string;
    readonly name: string;
  };

  /**
   * Stack tags from the artifact
   */
  readonly tags: Record<string, string>;
}

/**
 * What an engine supports beyond prepare, execute, destroy and outputs.
 *
 * The toolkit maps these to options: an option the engine cannot honour is
 * refused for that stack, or reported in a notice when it is only a default.
 */
export interface EngineCapabilities {
  /**
   * Whether a failed deployment is rolled back
   */
  readonly rollback: boolean;

  /**
   * Whether the engine accepts stack parameters (`EnginePrepareOptions.parameters`)
   */
  readonly parameters: boolean;

  /**
   * Whether the engine applies stack tags (`EnginePrepareOptions.tags`)
   */
  readonly tags: boolean;
}

/**
 * A progress event an engine reports while it works
 */
export interface EngineProgressEvent {
  /**
   * Human-readable text. Must not contain sensitive values.
   */
  readonly message: string;

  /**
   * What the event is about
   *
   * @default 'info'
   */
  readonly status?: 'start' | 'progress' | 'complete' | 'errored' | 'info' | 'lock-wait';

  /**
   * The engine's address of the resource the event is about, if any
   */
  readonly resource?: string;
}

/**
 * Services the toolkit gives an engine for one operation on one stack
 */
export interface EngineContext {
  /**
   * The project directory, where `cdk.json` lives
   */
  readonly projectDirectory: string;

  /**
   * The engine's working directory for this stack, outside the cloud assembly.
   *
   * Keyed on engine id, resolved account, region and stack name, so a stack
   * keeps its workspace (and any local state in it) when its construct id changes.
   * The toolkit does not create it.
   */
  readonly workspaceDirectory: string;

  /**
   * The user's configuration for this engine (the engine's entry under
   * `engines` in `cdk.json`), opaque to the toolkit
   */
  readonly engineConfig: Record<string, unknown>;

  /**
   * Signalled when the user asks the operation to stop
   */
  readonly abortSignal?: AbortSignal;

  /**
   * Report progress to the user
   */
  progress(event: EngineProgressEvent): Promise<void>;
}

/**
 * Options for preparing a deployment
 */
export interface EnginePrepareOptions {
  /**
   * Stack parameter values. Only passed to engines with the `parameters` capability.
   */
  readonly parameters?: Record<string, string | undefined>;

  /**
   * Whether parameters not given keep their previous value
   */
  readonly usePreviousParameters?: boolean;

  /**
   * Stack tags. Only passed to engines with the `tags` capability.
   */
  readonly tags?: Record<string, string>;
}

/**
 * A change that deletes, replaces or stops managing an existing resource
 */
export interface EngineDestructiveChange {
  /**
   * The engine's address of the resource
   */
  readonly address: string;

  /**
   * What happens to the resource
   */
  readonly action: 'delete' | 'replace' | 'forget';

  /**
   * The resource type, if known
   */
  readonly resourceType?: string;
}

/**
 * A change computed by `prepare`, which `execute` applies unchanged
 */
export interface EnginePreparedChange {
  /**
   * Whether the change does nothing
   */
  readonly noOp: boolean;

  /**
   * The destructive parts of the change
   */
  readonly destructiveChanges: EngineDestructiveChange[];

  /**
   * How the change affects permissions; `'broadening'` when the engine cannot tell
   */
  readonly permissionChange: EnginePermissionChange;

  /**
   * Engine-owned reference to the prepared change, for example a plan file
   */
  readonly pendingChangeRef?: string;

  /**
   * The change, rendered for people.
   *
   * The text goes to the terminal, CI logs and programmatic IoHosts, so the
   * engine must have redacted every sensitive value from it already.
   */
  render(): string;
}

/**
 * The outcome of `execute` or `destroy`
 */
export type EngineResult =
  | EngineSuccessResult
  | EngineFailureResult;

/**
 * A successful operation
 */
export interface EngineSuccessResult {
  readonly type: 'success';

  /**
   * The stack outputs after a deployment; when absent the toolkit calls `outputs()`.
   * Sensitive values must be redacted.
   */
  readonly outputs?: Record<string, string>;

  /**
   * An identifier of the deployed stack, if the engine has one
   */
  readonly physicalId?: string;

  /**
   * For destroy: whether there was anything to destroy
   *
   * @default true
   */
  readonly existed?: boolean;
}

/**
 * A failed operation
 */
export interface EngineFailureResult {
  /**
   * `partial-apply`: failed after some changes were made, which were not rolled back.
   * `locked`: the stack's state is locked by another operation.
   * `failed`: failed before any change was made.
   */
  readonly type: 'partial-apply' | 'locked' | 'failed';

  /**
   * What went wrong, including how to recover
   */
  readonly message: string;
}

/**
 * A deployment engine, registered by a plugin with
 * `host.registerDeploymentEngineAlpha(engine)`.
 *
 * Every method gets the engine context for the stack it works on.
 */
export interface IDeploymentEngine {
  /**
   * The values of the `engine` property of `cdk:deployable` artifacts this engine deploys
   */
  readonly engineIds: string[];

  /**
   * What the engine supports for this stack
   */
  capabilities(stack: EngineStack): EngineCapabilities;

  /**
   * Compute the change that deploying the stack would make
   */
  prepare(stack: EngineStack, options: EnginePrepareOptions, context: EngineContext): Promise<EnginePreparedChange>;

  /**
   * Apply a prepared change
   */
  execute(stack: EngineStack, prepared: EnginePreparedChange, context: EngineContext): Promise<EngineResult>;

  /**
   * Release a prepared change that will not be executed
   */
  discard?(stack: EngineStack, prepared: EnginePreparedChange, context: EngineContext): Promise<void>;

  /**
   * Destroy everything the stack deployed
   */
  destroy(stack: EngineStack, context: EngineContext): Promise<EngineResult>;

  /**
   * The current outputs of the deployed stack; sensitive values must be redacted
   */
  outputs(stack: EngineStack, context: EngineContext): Promise<Record<string, string>>;
}

/**
 * Where engines live and how users configure them
 */
export interface DeploymentEngineSettings {
  /**
   * The project directory; engine workspaces go under `<projectDirectory>/.cdk-engine/`
   *
   * @default process.cwd()
   */
  readonly projectDirectory?: string;

  /**
   * Engine configuration by engine id, passed to the engine as `engineConfig`
   *
   * @default - no configuration
   */
  readonly config?: Record<string, Record<string, unknown>>;
}
