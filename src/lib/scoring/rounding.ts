// Half-away-from-zero rounding. JS `Math.round` is round-half-UP (toward +Infinity):
// Math.round(-0.5) === -0 and Math.round(2.5) === 3, which is asymmetric at negatives.
// The WHS rounds .5 away from zero. Taking the magnitude first, rounding, then
// reapplying the sign gives symmetric half-away-from-zero: 2.5 -> 3, -2.5 -> -3.
//
// Real course-handicap arithmetic does land on exactly .5 (index 11.3 on Streamsong Black's
// Black/Silver tee is 10.5), and floating point can store that as 10.499999999999998, which
// rounded a stroke short. So the value is snapped to nine decimals first. That cannot bump a
// genuine x.4999 up: an index has one decimal, a rating one and a slope none, so the closest a
// true result gets to a half without being one is about 1/1130 (a hundredth of that with a
// whole-percent allowance), thousands of times wider than the snap.
export function roundHalfAwayFromZero(value: number): number {
  const magnitude = Math.round(Math.abs(value) * 1e9) / 1e9
  return Math.sign(value) * Math.round(magnitude)
}
