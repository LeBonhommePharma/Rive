// Preload: run the suite as if it were FAKE_NOW (test harness only, not in the repo).
const target = Date.parse(process.env.FAKE_NOW); if (!Number.isFinite(target)) throw new Error("FAKE_NOW?");
const Real = Date; const delta = target - Real.now();
class Shifted extends Real { constructor(...a) { if (a.length === 0) super(Real.now() + delta); else super(...a); } static now() { return Real.now() + delta; } }
globalThis.Date = Shifted;
