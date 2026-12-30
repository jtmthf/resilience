/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

setFlagsFromString('--allow-natives-syntax')

/** Whether V8 keeps the properties of an object in their fast form, which ADR 0034 relies on. */
export const hasFastProperties = runInNewContext('(object) => %HasFastProperties(object)') as (
  object: object,
) => boolean
