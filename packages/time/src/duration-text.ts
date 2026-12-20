import { NANOSECONDS_PER } from './units.js'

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

function term(quantity: string, unit: bigint): bigint {
  const [whole = '', fraction = ''] = quantity.split(/[.,]/)
  const scaled = BigInt(whole + fraction) * unit
  const denominator = 10n ** BigInt(fraction.length)
  if (scaled % denominator !== 0n) {
    throw new RangeError('Duration term does not resolve to whole nanoseconds')
  }
  return scaled / denominator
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
    if (!match?.[1] || unit === undefined) {
      throw new RangeError('Invalid compact Duration')
    }
    total += term(match[1], unit)
  } while (token.lastIndex < input.length)
  return total
}

const ISO_TIME = /^PT(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?$/

function parseIso(input: string): bigint {
  const [, hours, minutes, seconds] = ISO_TIME.exec(input) ?? []
  if (
    (!hours && !minutes && !seconds) ||
    (hours && /[.,]/.test(hours) && (minutes || seconds)) ||
    (minutes && /[.,]/.test(minutes) && seconds)
  ) {
    throw new RangeError('Expected ISO elapsed time such as PT1H30M')
  }
  return (
    term(hours ?? '0', NANOSECONDS_PER.hour) +
    term(minutes ?? '0', NANOSECONDS_PER.minute) +
    term(seconds ?? '0', NANOSECONDS_PER.second)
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
