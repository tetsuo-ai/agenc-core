import { expect, test, vi } from "vitest";
import { subscribeChildEffectReviews, watchChildEffectReviews } from "../../src/session/child-effect-reviews.js";
import type { Event, Session } from "../../src/session/session.js";

/** Only the event log of a session: what the review fan-out reads. */
function eventLogSession() {
  const subscribers = new Set<(event: Event) => void>();
  const session = {
    eventLog: {
      subscribe(listener: (event: Event) => void) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
    },
  } as unknown as Session;
  const emit = (type: string): void => {
    for (const subscriber of subscribers) subscriber({ id: type, msg: { type, payload: {} } } as unknown as Event);
  };
  return { session, emit };
}

test("an owner that cannot publish its reviews neither throws out of the microtask nor stops the others", () => {
  const root = eventLogSession();
  const parent = eventLogSession();
  const child = eventLogSession();
  const told: string[] = [];
  watchChildEffectReviews(root.session, parent.session);
  watchChildEffectReviews(parent.session, child.session);
  subscribeChildEffectReviews(parent.session, () => {
    told.push("cancelled parent");
    throw new Error("AgenC daemon agent not running: parent");
  });
  subscribeChildEffectReviews(parent.session, () => { told.push("parent"); });
  subscribeChildEffectReviews(root.session, () => { told.push("root"); });

  // The daemon ends on an error that leaves a microtask, so it runs here.
  const queued: Array<() => void> = [];
  const queue = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((task) => { queued.push(task); });
  try {
    child.emit("effect_unknown_outcome");
  } finally {
    queue.mockRestore();
  }

  expect(queued).toHaveLength(1);
  expect(queued[0]).not.toThrow();
  expect(told).toEqual(["cancelled parent", "parent", "root"]);
});
