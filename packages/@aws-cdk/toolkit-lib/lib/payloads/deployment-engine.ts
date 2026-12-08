import type { EngineProgressEvent } from '../api/deployment-engine/deployment-engine';

/**
 * Progress of a stack that a deployment engine deploys or destroys
 */
export interface EngineProgress {
  /**
   * The engine id
   */
  readonly engine: string;

  /**
   * The stack name
   */
  readonly stackName: string;

  /**
   * The hierarchical id of the stack artifact
   */
  readonly hierarchicalId: string;

  /**
   * The progress event
   */
  readonly event: EngineProgressEvent;
}
