import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { SupportDesk, type Ticket } from './aging-example.ts'

function deskOf(maxTickets: number) {
  const referred: string[] = []
  const time = createVirtualClock()
  const desk = new SupportDesk({ maxTickets, refer: ({ id }) => void referred.push(id), time })
  const open = (id: string, severity: Ticket['severity']) => desk.open({ id, severity })
  const answerAll = async () => {
    const answered: string[] = []
    desk.close()
    await desk.work(({ id }) => {
      answered.push(id)
      return Promise.resolve()
    })
    return answered
  }
  return { time, open, referred, answerAll }
}

it('answers an old question before a new outage, but after earlier ones', async () => {
  const { time, open, answerAll } = deskOf(10)
  open('question', 'question')
  time.advanceBy(Duration.hours(1))
  open('early outage', 'outage')
  open('bug', 'bug')
  time.advanceBy(Duration.hours(3))
  // Equally pressing by now, so the one that arrived first is answered first.
  open('late outage', 'outage')
  expect(await answerAll()).toEqual(['early outage', 'question', 'bug', 'late outage'])
})

it('refers the least pressing ticket when the desk is full', async () => {
  const { time, open, referred, answerAll } = deskOf(2)
  open('old question', 'question')
  time.advanceBy(Duration.hours(2))
  open('new question', 'question')
  // The old question is more pressing than a new bug by now.
  expect(open('bug', 'bug')).toBe(true)
  expect(open('another bug', 'bug')).toBe(false)
  expect(open('outage', 'outage')).toBe(true)
  expect(referred).toEqual(['new question', 'another bug', 'bug'])
  expect(await answerAll()).toEqual(['outage', 'old question'])
})
