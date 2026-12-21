import { exactNanoseconds, NANOSECONDS_PER } from './units.js'

const compactUnits = new Map([
  ['w', NANOSECONDS_PER.week],
  ['d', NANOSECONDS_PER.day],
  ['h', NANOSECONDS_PER.hour],
  ['m', NANOSECONDS_PER.minute],
  ['s', NANOSECONDS_PER.second],
  ['ms', NANOSECONDS_PER.millisecond],
  ['us', NANOSECONDS_PER.microsecond],
  ['µs', NANOSECONDS_PER.microsecond],
  ['ns', NANOSECONDS_PER.nanosecond],
])

function termNanoseconds(quantity: string, nanosecondsPerUnit: bigint): bigint {
  const [whole = '', fraction = ''] = quantity.split(/[.,]/)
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
  if (input.startsWith('P')) {
    return parseIso(input)
  }
  const token = /(\d+(?:\.\d+)?)([a-zµ]+)\s*/y
  let total = 0n
  do {
    const match = token.exec(input)
    const unit = compactUnits.get(match?.[2] ?? '')
    if (match?.[1] === undefined || unit === undefined) {
      throw new RangeError('Invalid compact Duration')
    }
    total += termNanoseconds(match[1], unit)
  } while (token.lastIndex < input.length)
  return total
}

const ISO_TIME = /^PT(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?$/

function parseIso(input: string): bigint {
  const [, hours, minutes, seconds] = ISO_TIME.exec(input) ?? []
  if (
    (hours === undefined && minutes === undefined && seconds === undefined) ||
    (/[.,]/.test(hours ?? '') && (minutes !== undefined || seconds !== undefined)) ||
    (/[.,]/.test(minutes ?? '') && seconds !== undefined)
  ) {
    throw new RangeError('Expected ISO elapsed time such as PT1H30M')
  }
  return (
    termNanoseconds(hours ?? '0', NANOSECONDS_PER.hour) +
    termNanoseconds(minutes ?? '0', NANOSECONDS_PER.minute) +
    termNanoseconds(seconds ?? '0', NANOSECONDS_PER.second)
  )
}

export function formatDuration(value: bigint): string {
  const hours = value / NANOSECONDS_PER.hour
  const minutes = (value % NANOSECONDS_PER.hour) / NANOSECONDS_PER.minute
  const seconds = (value % NANOSECONDS_PER.minute) / NANOSECONDS_PER.second
  const nanos = value % NANOSECONDS_PER.second
  let text = 'PT'
  if (hours) text += `${hours}H`
  if (minutes) text += `${minutes}M`
  if (seconds || nanos || value === 0n) {
    const fraction = nanos ? '.' + String(nanos).padStart(9, '0').replace(/0+$/, '') : ''
    text += `${seconds}${fraction}S`
  }
  return text
}
