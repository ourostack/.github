// Turns the clock of this process, and of every node process it starts, by TURNED_BY milliseconds.
const by = Number(process.env.TURNED_BY || 0)
if (by && !globalThis.__turned) {
  globalThis.__turned = true
  const Real = Date
  class Turned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + by) } static now() { return Real.now() + by } }
  globalThis.Date = new Proxy(Turned, { apply: () => new Turned().toString() })
}
