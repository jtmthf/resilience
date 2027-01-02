import {
  DAY,
  exactNanoseconds,
  HOUR,
  MICROSECOND,
  MILLISECOND,
  MINUTE,
  NANOSECOND,
  SECOND,
  WEEK,
} from './units.js'

const compactUnits = new Map([
  ['w', WEEK],
  ['d', DAY],
  ['h', HOUR],
  ['m', MINUTE],
  ['s', SECOND],
  ['ms', MILLISECOND],
  ['us', MICROSECOND],
  ['µs', MICROSECOND],
  ['ns', NANOSECOND],
])

function termNanoseconds(quantity: string, nanosecondsPerUnit: bigint): bigint {
  const [whole = '', fraction = ''] = quantity.split('.')
  return exactNanoseconds(
    { numerator: BigInt(whole + fraction), denominator: 10n ** BigInt(fraction.length) },
    nanosecondsPerUnit,
  )
}

export function parseDuration(text: string): bigint {
  if (typeof text !== 'string') {
    throw new TypeError('Expected a Duration string')
  }
  const input = text.trim()
  const compact = input.startsWith('P') ? compactFromIso(input) : input
  const token = /(\d+(?:\.\d+)?)([a-zµ]+)\s*/y
  let total = 0n
  do {
    const match = token.exec(compact)
    const unit = compactUnits.get(match?.[2] ?? '')
    if (match?.[1] === undefined || unit === undefined) {
      throw new RangeError('Invalid compact Duration')
    }
    total += termNanoseconds(match[1], unit)
  } while (token.lastIndex < compact.length)
  return total
}

// Only the last quantity can have a fraction.
const ISO_TIME =
  /^PT(?=\d)(?:\d+(?:[.,]\d+(?=H$))?H)?(?:\d+(?:[.,]\d+(?=M$))?M)?(?:\d+(?:[.,]\d+)?S)?$/

/** Both notations share the letters of these units. */
function compactFromIso(input: string): string {
  if (!ISO_TIME.test(input)) {
    throw new RangeError('Expected ISO elapsed time such as PT1H30M')
  }
  return input.slice(2).replace(',', '.').toLowerCase()
}

export function formatDuration(value: bigint): string {
  const hours = value / HOUR
  const minutes = (value % HOUR) / MINUTE
  const seconds = (value % MINUTE) / SECOND
  const nanos = value % SECOND
  let text = 'PT'
  if (hours) text += `${hours}H`
  if (minutes) text += `${minutes}M`
  if (seconds || nanos || value === 0n) {
    const fraction = nanos ? '.' + String(nanos).padStart(9, '0').replace(/0+$/, '') : ''
    text += `${seconds}${fraction}S`
  }
  return text
}
