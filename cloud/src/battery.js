// Turns raw ADC readings from the board into an honest battery answer.
//
// The board sends: the voltage seen at the ADC pin (several samples, in millivolts), the divider
// ratio, and optionally two "probe" readings taken with the pin's internal pull-up and pull-down
// switched on. A pin with nothing connected simply follows those pulls (about 0 V to full scale);
// a pin held by a real divider moves much less. The probe is only a hint: very high-value dividers
// (about 1 Mohm and up) also move a lot, so it is never trusted on its own.

// Typical resting voltage of a 1S Li-ion/LiPo cell. It is an estimate: voltage sags under load
// and rises while charging, and cells differ.
const CURVE = [
  [4.20, 100], [4.15, 95], [4.11, 90], [4.08, 85], [4.02, 80], [3.98, 75], [3.95, 70],
  [3.91, 65], [3.87, 60], [3.85, 55], [3.84, 50], [3.82, 45], [3.80, 40], [3.79, 35],
  [3.77, 30], [3.75, 25], [3.73, 20], [3.71, 15], [3.69, 10], [3.61, 5], [3.27, 0],
];

export function percentFromVolts(v) {
  if (v >= CURVE[0][0]) return 100;
  if (v <= CURVE[CURVE.length - 1][0]) return 0;
  for (let i = 0; i < CURVE.length - 1; i++) {
    const [v1, p1] = CURVE[i];
    const [v2, p2] = CURVE[i + 1];
    if (v <= v1 && v >= v2) return Math.round(p2 + ((v - v2) / (v1 - v2)) * (p1 - p2));
  }
  return 0;
}

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function analyzeBattery({ fitted = null, ratio, samplesMv, probe = null } = {}) {
  if (fitted === false) {
    return { status: 'not_fitted', message: 'This board is set up without a battery voltage divider, so battery level cannot be measured.' };
  }
  const okNumber = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 5000;
  if (!Array.isArray(samplesMv) || samplesMv.length < 3 || samplesMv.length > 64 || !samplesMv.every(okNumber)
      || typeof ratio !== 'number' || !(ratio >= 1 && ratio <= 10)) {
    return { status: 'invalid', message: 'The board sent battery readings I could not use.' };
  }

  const mean = samplesMv.reduce((a, b) => a + b, 0) / samplesMv.length;
  const variance = samplesMv.reduce((a, b) => a + (b - mean) ** 2, 0) / samplesMv.length;
  const stdev = Math.sqrt(variance);
  const volts = (mean * ratio) / 1000;
  const base = { voltage: round(volts), pinMv: Math.round(mean), noiseMv: round(stdev, 1) };

  const swing = probe && okNumber(probe.upMv) && okNumber(probe.downMv) ? probe.upMv - probe.downMv : null;
  if (swing !== null && swing > 3000) {
    return { ...base, status: 'floating', message: 'The battery pin looks unconnected (it follows the internal pull-up and pull-down). The divider or battery is probably not wired.' };
  }
  if (stdev > 80) {
    return { ...base, status: 'unstable', message: 'The battery reading is jumping around, which usually means a floating pin or a loose wire. I cannot give a percentage.' };
  }
  if (volts < 2.0) {
    return { ...base, status: 'no_battery', message: 'The battery pin reads about 0 V: no battery connected, or the divider is not wired to the ADC pin or ground.' };
  }
  if (volts < 2.5) {
    return { ...base, status: 'too_low', message: 'The reading is too low for a lithium cell. It is probably a dead cell or a wiring problem, so I will not give a percentage.' };
  }
  if (volts > 4.5) {
    return { ...base, status: 'too_high', message: 'The reading is above any single lithium cell. The divider ratio may be wrong, or it is measuring a 5 V rail.' };
  }
  const charging = volts > 4.25;
  return {
    ...base,
    status: 'ok',
    percent: percentFromVolts(volts),
    message: charging
      ? 'Voltage is above a normal full cell, so it is probably charging or on USB power. Percentage is approximate.'
      : 'Estimated from the cell voltage. It is approximate and shifts under load.',
  };
}
