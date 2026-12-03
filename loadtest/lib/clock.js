// Virtual clock for load tests: Date.now() and new Date() run on simulated time, so a campaign that WhatsApp pacing
// spreads over two weeks can be simulated in minutes. Import this BEFORE any engine module.
const RealDate = Date
let offset = 0

class SimDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset)
    else super(...args)
  }
  static now() { return RealDate.now() + offset }
}
globalThis.Date = SimDate

export const clock = {
  now: () => RealDate.now() + offset,
  advanceTo(ms) { const target = ms - RealDate.now(); if (target > offset) offset = target },
  advanceBy(ms) { offset += ms },
  setTo(ms) { offset = ms - RealDate.now() },
  realNow: () => RealDate.now(),
}

// The number check pauses 1.5-4.5 s of REAL time after each WhatsApp lookup ("like a person opening a chat").
// On the virtual clock that pause is skipped (it is still counted in simulated time by the gaps around it);
// fetch timeouts (10 s, 15 s) and short retries are left alone.
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, (ms >= 1500 && ms <= 4500) ? 1 : ms, ...rest)
