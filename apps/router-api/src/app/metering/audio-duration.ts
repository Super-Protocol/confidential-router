/**
 * How long an uploaded recording is, read from its container header alone.
 *
 * The fallback for the per-second meter, and only the fallback: the upstream is
 * always asked for `verbose_json`, whose `duration` is the transcriber's own
 * measurement of what it actually processed, and that is the figure a generation
 * is billed on whenever it arrives. This is what the router falls back to when it
 * does not — an upstream that answered `{ text }` despite being asked otherwise,
 * or one whose `duration` is absent or nonsense.
 *
 * **Headers only, never a decode.** Every reader below walks a fixed-size
 * structure near the start of the file (and, for Ogg, the last page), bounded by
 * the buffer's own length. Nothing here allocates per sample, loops over frames,
 * or calls anything that could. A 25 MiB upload costs a few dozen reads.
 *
 * `null` is the honest answer for a container this does not know, a truncated
 * header, or a field that reads as zero — and the meter treats it as zero
 * seconds rather than inventing a figure, the way `token-estimator.ts` keeps its
 * estimate low rather than invented. A row whose duration came from here is an
 * estimate, not a receipt from the model; the row records the seconds either way,
 * exactly as an estimated token count is recorded without a marker beside it.
 */

/** Containers whose headers are read below, keyed by the extension clients send. */
const BY_EXTENSION: Record<string, (bytes: Buffer) => number | null> = {
  wav: wavSeconds,
  wave: wavSeconds,
  mp3: mp3Seconds,
  mpga: mp3Seconds,
  mpeg: mp3Seconds,
  ogg: oggSeconds,
  oga: oggSeconds,
  opus: oggSeconds,
  flac: flacSeconds,
  m4a: mp4Seconds,
  mp4: mp4Seconds,
};

/**
 * The duration in seconds, or null.
 *
 * The filename only picks the first reader to try; the magic bytes decide. A
 * client that posts `recording.dat` is still read correctly, and one that posts
 * a FLAC called `.mp3` is read as the FLAC it is — which matters because the
 * extension is the one part of an upload nobody validates.
 */
export function audioDurationSeconds(bytes: Buffer, filename: string | null): number | null {
  const extension = filename?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const preferred = extension ? BY_EXTENSION[extension] : undefined;
  const readers = preferred ? [preferred, ...READERS] : READERS;
  const ceiling = plausibleSecondsIn(bytes.length);
  for (const read of readers) {
    const seconds = read(bytes);
    if (seconds !== null && Number.isFinite(seconds) && seconds > 0 && seconds <= ceiling) {
      // Three decimals: the meter prices per second and the console shows
      // seconds, so a millisecond is the smallest figure either has any use for.
      return Number(seconds.toFixed(3));
    }
  }
  return null;
}

/**
 * The lowest bitrate any of these containers carries speech at, as bytes per
 * second — the figure that bounds how long an upload can *claim* to be.
 *
 * This matters because the fields the readers above trust are chosen by whoever
 * posted the file: FLAC's 36-bit sample count, Ogg's 64-bit granule position and
 * MP3's Xing frame count are all attacker-controlled, and this path is the one
 * that decides what a request is billed. A 1 KiB upload declaring nine hours of
 * audio is not a recording, and without a bound it would be a nine-hour invoice.
 *
 * 2 kbit/s is deliberately below anything real — Opus encodes intelligible
 * speech at 6 kbit/s and the other four containers are far above that — so the
 * bound never refuses an honest file while still tying the claim to the bytes
 * the client actually uploaded. A 25 MiB file can therefore say at most ~29
 * hours, and a small one almost nothing.
 *
 * Only the fallback is bounded. The upstream's own `verbose_json.duration` is a
 * measurement by the attested endpoint an operator pinned, which is a different
 * trust relationship and the reason that figure is preferred in the first place.
 */
const MIN_BYTES_PER_SECOND = 250;

function plausibleSecondsIn(byteLength: number): number {
  return byteLength / MIN_BYTES_PER_SECOND;
}

/**
 * RIFF/WAVE: the `fmt ` chunk's byte rate against the `data` chunk's length.
 *
 * Byte rate rather than `sampleRate × channels × bits / 8` because it is the
 * field the format defines for exactly this and is correct for the compressed
 * WAV codecs too, where the arithmetic one is not.
 */
function wavSeconds(bytes: Buffer): number | null {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let byteRate = 0;
  let cursor = 12;
  while (cursor + 8 <= bytes.length) {
    const id = bytes.toString('ascii', cursor, cursor + 4);
    const size = bytes.readUInt32LE(cursor + 4);
    const body = cursor + 8;
    if (id === 'fmt ' && body + 16 <= bytes.length) {
      byteRate = bytes.readUInt32LE(body + 8);
    }
    if (id === 'data') {
      // `size` can be a placeholder (0, or 0xffffffff) on a stream written
      // without seeking back: what is actually there is what is left of the file.
      const actual = Math.min(size || Number.POSITIVE_INFINITY, bytes.length - body);
      return byteRate > 0 ? actual / byteRate : null;
    }
    // Chunks are padded to an even length; the size field is not.
    cursor = body + size + (size % 2);
  }
  return null;
}

/**
 * FLAC: STREAMINFO carries the total sample count and the sample rate outright.
 *
 * The bit layout is the trap. STREAMINFO's body starts at byte 8, and from byte
 * 18 the fields are 20 bits of sample rate, **3 of channel count, 5 of bits per
 * sample**, then 36 of total samples — so the sample count begins in the low
 * nibble of byte 21 and not of byte 20. Reading it a byte early shifts it by
 * 2^32 and turns a two-second clip into a day of audio, which on a per-second
 * meter is a bill rather than a display bug.
 */
function flacSeconds(bytes: Buffer): number | null {
  if (bytes.length < 42 || bytes.toString('ascii', 0, 4) !== 'fLaC') {
    return null;
  }
  const sampleRate = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
  // 36 bits: the low 4 bits of byte 21 are its top, bytes 22-25 the rest.
  const totalSamples = (bytes[21] & 0x0f) * 2 ** 32 + bytes.readUInt32BE(22);
  return sampleRate > 0 && totalSamples > 0 ? totalSamples / sampleRate : null;
}

/** Sample counts per MPEG audio frame, by version index then layer index. */
const MPEG_SAMPLES: Record<number, Record<number, number>> = {
  // MPEG-1: Layer I, II, III
  3: { 3: 384, 2: 1152, 1: 1152 },
  // MPEG-2 and MPEG-2.5 halve Layer III
  2: { 3: 384, 2: 1152, 1: 576 },
  0: { 3: 384, 2: 1152, 1: 576 },
};

const MPEG1_BITRATES: Record<number, number[]> = {
  3: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
};

const MPEG2_BITRATES: Record<number, number[]> = {
  3: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  1: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

const MPEG_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/**
 * MPEG audio: the first frame header, plus its Xing/Info frame count when the
 * encoder wrote one.
 *
 * Two cases, and the VBR one is why the header is read at all rather than
 * dividing the file by a nominal bitrate. A LAME or Xing header names the exact
 * number of frames in the stream, which with the frame's own sample count is the
 * duration to the millisecond. Without one the stream is assumed constant
 * bitrate, which is what a CBR encoder produces and what the arithmetic is right
 * about — and a VBR stream with no header is the one case this reader is
 * approximate on. An upstream `duration` beats both, which is why it is asked
 * for first.
 */
function mp3Seconds(bytes: Buffer): number | null {
  const start = afterId3(bytes);
  const header = firstFrameHeader(bytes, start);
  if (!header) {
    return null;
  }
  const { offset, version, layer, bitrate, sampleRate, padding } = header;
  const samplesPerFrame = MPEG_SAMPLES[version]?.[layer];
  if (!samplesPerFrame || sampleRate <= 0) {
    return null;
  }

  const frames = xingFrameCount(bytes, header);
  if (frames !== null && frames > 0) {
    return (frames * samplesPerFrame) / sampleRate;
  }
  if (bitrate <= 0) {
    return null;
  }
  // Constant bitrate: what is left of the file after the tag, over bytes/second.
  const frameBytes = Math.floor((samplesPerFrame / 8) * ((bitrate * 1000) / sampleRate)) + padding;
  if (frameBytes <= 0) {
    return null;
  }
  return ((bytes.length - offset) / frameBytes) * (samplesPerFrame / sampleRate);
}

/** Past an ID3v2 tag, whose 28-bit synchsafe size is the one field needed here. */
function afterId3(bytes: Buffer): number {
  if (bytes.length < 10 || bytes.toString('ascii', 0, 3) !== 'ID3') {
    return 0;
  }
  const size = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  return Math.min(10 + size, bytes.length);
}

interface FrameHeader {
  offset: number;
  version: number;
  layer: number;
  bitrate: number;
  sampleRate: number;
  padding: number;
  channelMode: number;
}

/**
 * The first valid frame header at or after `from`.
 *
 * Scanned rather than assumed at `from`, because a tag's declared size is
 * routinely a few bytes off and a stream can carry junk before its first sync
 * word. The scan is bounded: a file with no frame header in its first 64 KiB is
 * not an MPEG stream this reader can say anything about.
 */
function firstFrameHeader(bytes: Buffer, from: number): FrameHeader | null {
  const limit = Math.min(bytes.length - 4, from + 64 * 1024);
  for (let offset = from; offset <= limit; offset += 1) {
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) {
      continue;
    }
    const version = (bytes[offset + 1] >> 3) & 0b11;
    const layer = (bytes[offset + 1] >> 1) & 0b11;
    const bitrateIndex = (bytes[offset + 2] >> 4) & 0b1111;
    const sampleRateIndex = (bytes[offset + 2] >> 2) & 0b11;
    // `version 1` and `layer 0` are the reserved values, and a bitrate or sample
    // rate index of all ones is "free"/reserved — none of them is a frame.
    if (version === 1 || layer === 0 || bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) {
      continue;
    }
    const bitrates = version === 3 ? MPEG1_BITRATES : MPEG2_BITRATES;
    return {
      offset,
      version,
      layer,
      bitrate: bitrates[layer]?.[bitrateIndex] ?? 0,
      sampleRate: MPEG_SAMPLE_RATES[version]?.[sampleRateIndex] ?? 0,
      padding: (bytes[offset + 2] >> 1) & 1,
      channelMode: (bytes[offset + 3] >> 6) & 0b11,
    };
  }
  return null;
}

/**
 * The frame count an encoder recorded in the first frame's side-information
 * area, where both Xing (VBR) and Info (CBR with a header) put it.
 *
 * Its offset depends on the version and whether the stream is mono, which is why
 * those are passed in rather than guessed.
 */
function xingFrameCount(bytes: Buffer, frame: Pick<FrameHeader, 'offset' | 'version' | 'channelMode'>): number | null {
  const mono = frame.channelMode === 3;
  const sideInfo = frame.version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const at = frame.offset + 4 + sideInfo;
  if (at + 12 > bytes.length) {
    return null;
  }
  const tag = bytes.toString('ascii', at, at + 4);
  if (tag !== 'Xing' && tag !== 'Info') {
    return null;
  }
  const flags = bytes.readUInt32BE(at + 4);
  // Bit 0 is "frames present"; without it there is no count to read.
  return flags & 0x1 ? bytes.readUInt32BE(at + 8) : null;
}

/**
 * Ogg: the last page's granule position, against the rate its first page names.
 *
 * The granule position of the final page is the stream's length in samples,
 * which is exactly the figure wanted and is why this container needs no frame
 * walk either. Opus always counts granules at 48 kHz whatever it was recorded
 * at, and subtracts its pre-skip; Vorbis counts at the rate in its identification
 * header.
 */
function oggSeconds(bytes: Buffer): number | null {
  if (bytes.length < 28 || bytes.toString('ascii', 0, 4) !== 'OggS') {
    return null;
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 4096));
  let rate = 0;
  let preSkip = 0;
  const opus = head.indexOf('OpusHead', 0, 'ascii');
  if (opus >= 0 && opus + 12 <= bytes.length) {
    rate = 48000;
    preSkip = bytes.readUInt16LE(opus + 10);
  } else {
    const vorbis = head.indexOf('\x01vorbis', 0, 'latin1');
    if (vorbis >= 0 && vorbis + 16 <= bytes.length) {
      rate = bytes.readUInt32LE(vorbis + 12);
    }
  }
  if (rate <= 0) {
    return null;
  }

  // The last page header, found from the end: an Ogg page is at most ~65 KiB, so
  // the final capture pattern is always inside this window.
  const tailFrom = Math.max(0, bytes.length - 70 * 1024);
  const last = bytes.lastIndexOf('OggS', bytes.length, 'ascii');
  if (last < tailFrom || last + 14 > bytes.length) {
    return null;
  }
  // 64-bit little-endian, read as two halves: a granule above 2^53 is not a
  // recording anybody uploaded, and `readBigUInt64LE` would only add a cast.
  const granule = bytes.readUInt32LE(last + 6) + bytes.readUInt32LE(last + 10) * 2 ** 32;
  const samples = granule - preSkip;
  return samples > 0 ? samples / rate : null;
}

/** ISO base media (MP4/M4A): `moov` → `mvhd`'s duration over its timescale. */
function mp4Seconds(bytes: Buffer): number | null {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') {
    return null;
  }
  const moov = findBox(bytes, 'moov', { from: 0, until: bytes.length });
  if (!moov) {
    return null;
  }
  const mvhd = findBox(bytes, 'mvhd', { from: moov.body, until: moov.end });
  if (!mvhd || mvhd.body + 4 > bytes.length) {
    return null;
  }
  const version = bytes[mvhd.body];
  // The bound is the **end** of the last read, not its offset: `readUInt32BE`
  // throws `ERR_OUT_OF_RANGE` on a short buffer, and a throw from here would
  // reach the gateway as a 500 on a request whose metering row is already open.
  // A truncated upload has to read as "no duration", like every other one.
  if (version === 1) {
    if (mvhd.body + 32 > bytes.length) {
      return null;
    }
    // Version 1 widens both fields to 64 bits and moves them 8 bytes along.
    const timescale = bytes.readUInt32BE(mvhd.body + 20);
    const duration = bytes.readUInt32BE(mvhd.body + 24) * 2 ** 32 + bytes.readUInt32BE(mvhd.body + 28);
    return timescale > 0 ? duration / timescale : null;
  }
  if (mvhd.body + 20 > bytes.length) {
    return null;
  }
  const timescale = bytes.readUInt32BE(mvhd.body + 12);
  const duration = bytes.readUInt32BE(mvhd.body + 16);
  return timescale > 0 ? duration / timescale : null;
}

/** One box at this level of the tree, by four-character type. */
function findBox(
  bytes: Buffer,
  type: string,
  range: { from: number; until: number },
): { body: number; end: number } | null {
  const { from, until } = range;
  let cursor = from;
  while (cursor + 8 <= Math.min(until, bytes.length)) {
    const size = bytes.readUInt32BE(cursor);
    const name = bytes.toString('ascii', cursor + 4, cursor + 8);
    // `0` means "to the end of the file"; `1` means a 64-bit size follows.
    const body = size === 1 ? cursor + 16 : cursor + 8;
    const end = size === 0 ? bytes.length : size === 1 ? bytes.length : cursor + size;
    if (name === type) {
      return { body, end: Math.min(end, until) };
    }
    if (end <= cursor) {
      return null;
    }
    cursor = end;
  }
  return null;
}

/** Tried in turn when the extension says nothing, each gated by its own magic. */
const READERS = [wavSeconds, flacSeconds, oggSeconds, mp4Seconds, mp3Seconds];
