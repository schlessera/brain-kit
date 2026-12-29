/** Loaded only in the real discovery CLI child, after the offline guard. */
import "./route-http-replay.js";
import { RateLimiter } from "@schlessera/brain-scrape";

// Advance only the scraper's clock. A full 30-request replay must not sleep
// through the product's pacing, and the real limiter still grants each slot.
let now = 0;
const clock = new RateLimiter({
  clock: {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  },
});
const acquire = RateLimiter.prototype.acquire;
RateLimiter.prototype.acquire = function (host, delay, signal) {
  return acquire.call(clock, host, delay, signal);
};

// Fail even if the implementation reads the line without returning it.
const parse = JSON.parse;
JSON.parse = (source, reviver) => {
  const value = parse(source, reviver);
  if (value?.geo?.["@type"] === "GeoShape") {
    Object.defineProperty(value.geo, "line", {
      get() {
        throw new Error("Read forbidden route geometry");
      },
    });
  }
  return value;
};
