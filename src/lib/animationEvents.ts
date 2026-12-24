/**
 * Keeps endless animations off the main thread.
 *
 * React listens at the root for every event it knows, `animationiteration` among them. As soon as a page has one such
 * listener the browser must wake the main thread at every lap of every animation, and it restyles all the running ones
 * each time. With a few agents working (their icons, tab spinners and status dots) there is always a lap about to end,
 * so that happened on every frame of the monitor: 60 % of a core at 144 Hz with nothing else going on. Without the
 * listener the very same animations run on the compositor alone.
 *
 * Maquina never reacts to a lap, so the listener is not registered. `onAnimationIteration` therefore never fires; the
 * test in scripts/animationEvents.test.ts fails if someone starts to use it.
 */
const UNUSED = new Set(["animationiteration", "webkitAnimationIteration"]);

/** Call before React creates its root (it registers its listeners there and on every portal's container). */
export function skipAnimationIterationEvents(target: Pick<EventTarget, "addEventListener"> = EventTarget.prototype): void {
  const add = target.addEventListener;
  target.addEventListener = function (this: EventTarget, type: string, ...rest: [EventListenerOrEventListenerObject | null, (boolean | AddEventListenerOptions)?]) {
    if (!UNUSED.has(type)) add.call(this, type, ...rest);
  };
}
