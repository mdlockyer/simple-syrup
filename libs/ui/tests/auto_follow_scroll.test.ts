import {
  AUTO_FOLLOW_REATTACH_PX,
  AUTO_FOLLOW_UPWARD_COOLDOWN_MS,
  createAutoFollowScrollState,
  onAutoFollowDownwardIntent,
  onAutoFollowScrollEvent,
  onAutoFollowUpwardIntent,
  pauseAutoFollow,
  recordProgrammaticFollow,
  resetAutoFollow,
  syncAutoFollow,
} from '@deepseek-chat/lib-ui'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const makeRng = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

describe('lib-ui autoFollowScroll', () => {
  it('disengages immediately on small upward scroll inside the bottom zone while streaming (zero tug-of-war)', () => {
    let scrollHeight = 2000
    const clientHeight = 800
    let scrollTop = 1200
    let state = recordProgrammaticFollow(createAutoFollowScrollState(true), scrollTop)

    // Scrollbar drag or scroll event moving up by just 4px (well inside AUTO_FOLLOW_REATTACH_PX).
    scrollTop = 1196
    state = onAutoFollowScrollEvent(state, { scrollTop, scrollHeight, clientHeight }, 100)
    assert.equal(state.following, false)

    // 30 streaming chunks arrive every 16ms while the user keeps scrolling up slowly:
    // auto-follow must NEVER re-enable or pull scrollTop back down.
    for (let tick = 1; tick <= 30; tick += 1) {
      scrollHeight += 28
      assert.equal(state.following, false, `must stay disengaged at streaming tick ${tick}`)
      scrollTop = Math.max(0, scrollTop - 6)
      state = onAutoFollowScrollEvent(
        state,
        { scrollTop, scrollHeight, clientHeight },
        100 + tick * 16
      )
      assert.equal(state.following, false)
    }
  })

  it('disengages on trackpad wheel-up before any scroll event fires and blocks re-attach during cooldown', () => {
    const clientHeight = 800
    let scrollHeight = 2000
    let scrollTop = 1200
    let state = recordProgrammaticFollow(createAutoFollowScrollState(true), scrollTop)

    // User starts a trackpad upward swipe (wheel deltaY < 0) at t=100ms.
    state = onAutoFollowUpwardIntent(state, 100)
    assert.equal(state.following, false)

    // Even if a micro-jitter +1px scroll event or height morph sync arrives within cooldown, stay disengaged.
    state = onAutoFollowScrollEvent(state, { scrollTop: 1199, scrollHeight, clientHeight }, 150)
    assert.equal(state.following, false)
    state = syncAutoFollow(state, { scrollTop: 1199, scrollHeight, clientHeight }, 200)
    assert.equal(state.following, false)

    // After explicit downward intent and scrolling down into the bottom zone, re-attach cleanly.
    scrollHeight += 80
    state = onAutoFollowDownwardIntent(state)
    scrollTop = 1272 // distance = 8 <= AUTO_FOLLOW_REATTACH_PX
    state = onAutoFollowScrollEvent(state, { scrollTop, scrollHeight, clientHeight }, 220)
    assert.equal(state.following, true)
  })

  it('re-attaches after cooldown expires only when scrolling downward into the bottom zone', () => {
    const clientHeight = 800
    const scrollHeight = 2000
    let state = pauseAutoFollow(createAutoFollowScrollState(true), 900)

    // Stationary scroll event near bottom (delta === 0) does NOT re-attach.
    state = onAutoFollowScrollEvent(
      pauseAutoFollow(state, 1196),
      { scrollTop: 1196, scrollHeight, clientHeight },
      1000
    )
    assert.equal(state.following, false)

    // Upward scroll event near bottom does NOT re-attach.
    state = onAutoFollowScrollEvent(
      pauseAutoFollow(state, 1200),
      { scrollTop: 1195, scrollHeight, clientHeight },
      1000
    )
    assert.equal(state.following, false)

    // Downward scroll event landing outside AUTO_FOLLOW_REATTACH_PX stays disengaged.
    state = onAutoFollowScrollEvent(
      pauseAutoFollow(state, 900),
      { scrollTop: 1200 - AUTO_FOLLOW_REATTACH_PX - 4, scrollHeight, clientHeight },
      1000
    )
    assert.equal(state.following, false)

    // Downward scroll event landing inside AUTO_FOLLOW_REATTACH_PX after cooldown re-attaches.
    state = onAutoFollowScrollEvent(
      state,
      { scrollTop: 1200 - AUTO_FOLLOW_REATTACH_PX + 2, scrollHeight, clientHeight },
      1000 + AUTO_FOLLOW_UPWARD_COOLDOWN_MS
    )
    assert.equal(state.following, true)
  })

  it('keeps following across macOS bottom rubber-band bounce-back, Retina subpixel clamping, and content growth', () => {
    const clientHeight = 800
    let scrollHeight = 2000
    let state = recordProgrammaticFollow(createAutoFollowScrollState(true), 1200)

    // User overscrolls down past the bottom (macOS elastic bounce: scrollTop = 1225, distance = -25).
    state = onAutoFollowScrollEvent(state, { scrollTop: 1225, scrollHeight, clientHeight }, 100)
    assert.equal(state.following, true)

    // macOS bounces scrollTop back up to maxScroll (delta = -25, distance = 0): must NOT detach.
    state = onAutoFollowScrollEvent(state, { scrollTop: 1200, scrollHeight, clientHeight }, 132)
    assert.equal(state.following, true)

    // Retina subpixel clamp (scrollTop = 1199.5, distance = 0.5): must NOT detach.
    state = onAutoFollowScrollEvent(state, { scrollTop: 1199.5, scrollHeight, clientHeight }, 148)
    assert.equal(state.following, true)

    // Content grows while browser fires a deferred scroll at prior scrollTop (delta === 0): stays following.
    scrollHeight = 2060
    state = onAutoFollowScrollEvent(state, { scrollTop: 1199.5, scrollHeight, clientHeight }, 164)
    assert.equal(state.following, true)
  })

  it('preserves non-fighting invariant across 100 randomized streaming + user-scroll sequences', () => {
    const clientHeight = 800
    for (let seed = 1; seed <= 100; seed += 1) {
      const rand = makeRng(seed)
      let scrollHeight = 1600
      let scrollTop = 800
      let now = 0
      let state = resetAutoFollow(true, scrollTop)

      for (let step = 0; step < 60; step += 1) {
        now += 16
        const action = rand()
        if (action < 0.4) {
          // Streaming chunk arrives.
          scrollHeight += Math.floor(rand() * 50) + 8
          if (state.following) {
            scrollTop = Math.max(0, scrollHeight - clientHeight)
            state = recordProgrammaticFollow(state, scrollTop)
          }
        } else if (action < 0.7) {
          // User scrolls up by 2..80px.
          const up = Math.floor(rand() * 78) + 2
          const before = scrollTop
          scrollTop = Math.max(0, scrollTop - up)
          state = onAutoFollowScrollEvent(state, { scrollTop, scrollHeight, clientHeight }, now)
          const distance = Math.max(0, scrollHeight - clientHeight) - scrollTop
          if (before - scrollTop >= 1 && distance >= 2) {
            assert.equal(
              state.following,
              false,
              `seed ${seed} step ${step}: upward scroll must always disengage`
            )
          }
        } else {
          // User scrolls down by 2..120px.
          const down = Math.floor(rand() * 118) + 2
          const maxScroll = Math.max(0, scrollHeight - clientHeight)
          scrollTop = Math.min(maxScroll, scrollTop + down)
          state = onAutoFollowDownwardIntent(state)
          state = onAutoFollowScrollEvent(state, { scrollTop, scrollHeight, clientHeight }, now)
        }
      }
    }
  })
})
