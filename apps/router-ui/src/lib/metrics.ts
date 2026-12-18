/**
 * The units Activity and Logs render that are neither money nor a plain count:
 * token volumes, latencies, throughput and coverage ratios.
 *
 * `format.ts` keeps money and digests, which every screen needs; these are the
 * metering units, and they live apart so a change to one cannot surprise the
 * other.
 */

const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const EXACT = new Intl.NumberFormat('en-US');

/** `598M`, `11K`, `842`. Used wherever a token or request count is a headline. */
export function formatCount(value: number): string {
  return value < 1000 ? EXACT.format(value) : COMPACT.format(value);
}

/** Exact, grouped — for a table cell, where the number is read not scanned. */
export function formatExact(value: number): string {
  return EXACT.format(value);
}

/**
 * `312 ms` under a second, `1.4 s` above it. Null renders as an em dash: a
 * missing time-to-first-token means the request never reported one (it was not
 * streamed, or it failed), which is not the same as zero.
 */
export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
}

/**
 * A transcription's billed quantity: `3.52 s`, `1:04` past a minute (SUP-1128).
 *
 * Minutes above sixty seconds because that is how long a recording is described
 * — "182 s" is a figure nobody reads as three minutes — and milliseconds below
 * ten seconds, which is where a voice note lives and where the second decimal is
 * the difference between two prices.
 */
export function formatAudioSeconds(value: number): string {
  if (value < 10) return `${Number(value.toFixed(2))} s`;
  // Rounded to whole seconds *first*, then split. Flooring the minutes and
  // rounding the remainder separately printed 119.6 s as `1:60`.
  const whole = Math.round(value);
  if (whole < 60) return `${whole} s`;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** `48.2 tok/s`, or an em dash when the generation reported no throughput. */
export function formatTokensPerSecond(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${value.toFixed(1)} tok/s`;
}

/**
 * A 0–1 ratio as a percentage. Rounded to a whole number above 99.5% only when
 * it really is 100% — "100%" printed for 0.999 would claim every response was
 * covered when one was not.
 */
export function formatRatio(ratio: number): string {
  if (ratio >= 1) return '100%';
  if (ratio > 0 && ratio < 0.01) return '<1%';
  const rounded = Math.floor(ratio * 1000) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}
