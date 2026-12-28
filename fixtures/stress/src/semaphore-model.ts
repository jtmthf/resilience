/**
 * A caller in the model. Its states are those of `models/semaphore/Permit.tla`,
 * where `owned` covers the fulfilled and holding states.
 */
export interface ModelRequest {
  readonly id: number
  readonly weight: number
  state: 'waiting' | 'reserved' | 'owned' | 'ended'
}

/**
 * The rules of a weighted FIFO semaphore, written apart from the implementation.
 * The property test in `packages/sync` has a model that rescans every request at
 * each step. This one forgets ended requests, so that it can follow a million.
 */
export class SemaphoreModel {
  readonly #waiting: ModelRequest[] = []
  readonly #reserved: ModelRequest[] = []
  #capacity: number
  #inUse = 0
  #requests = 0

  constructor(capacity: number) {
    this.#capacity = capacity
  }

  get capacity(): number {
    return this.#capacity
  }

  /** Weight that is owned or reserved. */
  get inUse(): number {
    return this.#inUse
  }

  get pending(): number {
    return this.#waiting.length + this.#reserved.length
  }

  /** Whether a new caller would get this weight at once. */
  admits(weight: number): boolean {
    return this.#waiting.length === 0 && this.#inUse + weight <= this.#capacity
  }

  acquire(weight: number): ModelRequest {
    const admitted = this.admits(weight)
    const request: ModelRequest = {
      id: this.#requests,
      weight,
      state: admitted ? 'owned' : 'waiting',
    }
    this.#requests += 1
    if (admitted) this.#inUse += weight
    else this.#waiting.push(request)
    return request
  }

  release(request: ModelRequest): void {
    if (request.state !== 'owned') {
      throw new Error(`Caller ${request.id} released a permit while ${request.state}`)
    }
    request.state = 'ended'
    this.#inUse -= request.weight
    this.#reserve()
  }

  /** Ends a wait. Returns false for a caller that no longer waits. */
  interrupt(request: ModelRequest): boolean {
    if (request.state === 'waiting') {
      this.#waiting.splice(this.#waiting.indexOf(request), 1)
    } else if (request.state === 'reserved') {
      this.#reserved.splice(this.#reserved.indexOf(request), 1)
      this.#inUse -= request.weight
    } else {
      return false
    }
    request.state = 'ended'
    this.#reserve()
    return true
  }

  resize(capacity: number): void {
    this.#capacity = capacity
    this.#reserve()
  }

  /** Turns every reservation into ownership, which happens in the microtask after it was made. */
  fulfill(): void {
    for (const request of this.#reserved.splice(0)) request.state = 'owned'
  }

  #reserve(): void {
    let [head] = this.#waiting
    while (head !== undefined && this.#inUse + head.weight <= this.#capacity) {
      this.#waiting.shift()
      head.state = 'reserved'
      this.#inUse += head.weight
      this.#reserved.push(head)
      head = this.#waiting[0]
    }
  }
}
