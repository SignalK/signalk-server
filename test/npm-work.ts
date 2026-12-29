import { expect } from 'chai'
import { npmWorkFor, queueNpmJob, startNextQueued } from '../src/npm-work'

describe('npm work of a config directory', () => {
  it('runs a job queued while an App Store operation runs after it', async () => {
    const configPath = '/tmp/sk-npm-work-queue'
    const work = npmWorkFor(configPath)
    work.running = { name: 'some-plugin', output: [] }
    const order: string[] = []
    let finish!: () => void
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })

    const { queued } = queueNpmJob(configPath, async () => {
      order.push('restore')
      finish()
    })
    expect(queued).to.equal(true)
    expect(order).to.deep.equal([])

    order.push('install done')
    work.running = undefined
    startNextQueued(work)
    await finished
    expect(order).to.deep.equal(['install done', 'restore'])
  })

  it('holds back the next job until the running one has settled', async () => {
    const configPath = '/tmp/sk-npm-work-hold'
    const work = npmWorkFor(configPath)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    expect(queueNpmJob(configPath, () => held).queued).to.equal(false)
    let secondRan = false
    expect(
      queueNpmJob(configPath, async () => {
        secondRan = true
      }).queued
    ).to.equal(true)

    await new Promise((resolve) => setImmediate(resolve))
    expect(secondRan).to.equal(false)
    release()
    for (let i = 0; i < 10 && !secondRan; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(secondRan).to.equal(true)
    expect(work.running).to.equal(undefined)
  })
})
