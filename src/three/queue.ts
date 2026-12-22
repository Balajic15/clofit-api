/** Where 3D jobs wait for the dispatcher: BullMQ on Redis. */
import type { Job3dKind } from './types.js';

export interface Queue3d {
  /** The BullMQ job id is the Mongo job id, so adding the same job twice is a no-op. */
  add(kind: Job3dKind, jobId: string): Promise<void>;
  close(): Promise<void>;
}
