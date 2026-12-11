// Just enough of a browser for the site's modules to load in Node (node --test). When imported they set up
// listeners, look up elements and start the price service's timers; none of that is used by the code under test.
// Import this first in every test file.
const noop = () => {};
const el = () => null;
globalThis.document ??= { getElementById: el, querySelector: el, querySelectorAll: () => [], addEventListener: noop, visibilityState: "hidden" };
globalThis.addEventListener ??= noop;
globalThis.removeEventListener ??= noop;
globalThis.dispatchEvent ??= noop;
// No network in tests: the price service's requests fail at once.
globalThis.fetch = () => Promise.reject(new Error("no network in tests"));
// Timers the modules start (price checks every few minutes) must not keep the test run open.
for (const k of ["setInterval", "setTimeout"]) {
  const orig = globalThis[k];
  globalThis[k] = (...a) => { const t = orig(...a); t?.unref?.(); return t; };
}
