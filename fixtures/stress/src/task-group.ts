import { TaskGroup, type TaskGroupOptions } from '@resiliencejs/sync'

export interface TaskGroupWorkloadOptions {
  /** How many children to start. */
  readonly size: number
  /** Replaces the group, so that a test can break it. */
  readonly create?: (options: TaskGroupOptions) => TaskGroup
}

export function createTaskGroup(options: TaskGroupOptions): TaskGroup {
  return new TaskGroup(options)
}
