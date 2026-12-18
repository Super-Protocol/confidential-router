import { describe, expect, it } from 'vitest';
import { audioDurationSeconds } from './audio-duration.js';

/**
 * The per-second meter's fallback, over synthesised container headers
 * (SUP-1128).
 *
 * The files below are headers and nothing else: each carries a real structure
 * with a silent or absent payload, because that is exactly what these readers
 * look at. Checking in megabytes of recorded speech would test the same four
 * field reads and make the repository bigger for it.
 */

/** A WAV header plus `bytes` of silence, as a recorder would write one. */
function wav({ sampleRate = 16_000, channels = 1, bits = 16, samples = 16_000 } = {}): Buffer {
  const byteRate = (sampleRate * channels * bits) / 8;
  const dataBytes = (samples * channels * bits) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

/**
 * An MPEG-1 Layer III frame header, optionally with the Xing frame count a VBR
 * encoder writes into the first frame's side-information area.
 */
function mp3({
  frames,
  bitrate = 128,
  id3 = false,
  headerOnly = false,
}: {
  frames?: number;
  bitrate?: number;
  id3?: boolean;
  headerOnly?: boolean;
} = {}): Buffer {
  // MPEG-1 Layer III, 128 kbps (index 9), 44.1 kHz (index 0), stereo.
  const bitrateIndex = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].indexOf(bitrate);
  const header = Buffer.from([0xff, 0xfb, (bitrateIndex << 4) | 0x00, 0x00]);
  const frameBytes = Math.floor((1152 / 8) * ((bitrate * 1000) / 44_100));
  const frame = Buffer.alloc(frameBytes);
  header.copy(frame, 0);
  if (frames !== undefined) {
    // Stereo MPEG-1: 32 bytes of side information before the tag.
    frame.write('Xing', 4 + 32, 'ascii');
    frame.writeUInt32BE(0x1, 4 + 32 + 4);
    frame.writeUInt32BE(frames, 4 + 32 + 8);
  }
  const tag = id3 ? Buffer.concat([Buffer.from('ID3\x03\x00\x00'), Buffer.from([0, 0, 0x01, 0x00])]) : Buffer.alloc(0);
  const padding = id3 ? Buffer.alloc(128) : Buffer.alloc(0);
  // The frames the header claims are actually there. A CBR file is the first
  // frame repeated, which is what its duration is measured from; a VBR one
  // declares its count, and a fixture that declared 100 frames in one frame's
  // worth of bytes would be a crafted file by the plausibility bound above.
  const rest = Buffer.alloc(headerOnly ? 0 : frameBytes * ((frames ?? 10) - 1));
  return Buffer.concat([tag, padding, frame, rest]);
}

/**
 * A compressed container's payload: silence at a plausible bitrate for the
 * duration its header declares.
 *
 * The reader refuses a duration the uploaded bytes could not hold (the header
 * fields are chosen by whoever posted the file), so a header-only fixture is a
 * *crafted* file by that rule and reads as null. Padding each one to 4 kB per
 * second — well inside the 250 B/s floor — is what makes these fixtures honest
 * files rather than the attack they are otherwise indistinguishable from.
 */
function silence(seconds: number): Buffer {
  return Buffer.alloc(Math.ceil(seconds * 4000));
}

/**
 * A FLAC STREAMINFO block, laid out as the format defines it: 20 bits of sample
 * rate, **3 of channel count and 5 of bits per sample**, then 36 of total
 * samples.
 *
 * Those middle 8 bits are the point of writing this by hand. A fixture that
 * omitted them would agree with a reader that omitted them too, and the pair
 * would read a real file off by 2^32 samples — a two-second clip billed as a
 * day of audio.
 */
function flac({
  sampleRate = 44_100,
  totalSamples = 88_200,
  channels = 2,
  bitsPerSample = 16,
  /** Header only, which is how a crafted file looks to the plausibility bound. */
  headerOnly = false,
} = {}): Buffer {
  const bytes = Buffer.alloc(42);
  bytes.write('fLaC', 0, 'ascii');
  bytes[4] = 0x80; // last-metadata-block flag, type 0 (STREAMINFO)
  bytes.writeUIntBE(34, 5, 3);
  bytes[18] = (sampleRate >> 12) & 0xff;
  bytes[19] = (sampleRate >> 4) & 0xff;
  bytes[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0b111) << 1) | (((bitsPerSample - 1) >> 4) & 0b1);
  bytes[21] = (((bitsPerSample - 1) & 0b1111) << 4) | Math.floor(totalSamples / 2 ** 32);
  bytes.writeUInt32BE(totalSamples >>> 0, 22);
  return headerOnly ? bytes : Buffer.concat([bytes, silence(totalSamples / sampleRate)]);
}

/** An Ogg Opus stream: an identification page, then a last page with a granule. */
function oggOpus({ granule = 96_000, preSkip = 312, headerOnly = false } = {}): Buffer {
  const page = (granulePosition: number, payload: Buffer): Buffer => {
    const header = Buffer.alloc(27 + 1);
    header.write('OggS', 0, 'ascii');
    header.writeUInt32LE(granulePosition >>> 0, 6);
    header.writeUInt32LE(Math.floor(granulePosition / 2 ** 32), 10);
    header[26] = 1;
    header[27] = payload.length;
    return Buffer.concat([header, payload]);
  };
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1;
  head[9] = 2;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48_000, 12);
  const pages = Buffer.concat([page(0, head), page(granule, Buffer.from('audio'))]);
  // The padding goes *before* the last page, which is where the reader looks for
  // the final granule — appending it would hide the page the duration is in.
  return headerOnly
    ? pages
    : Buffer.concat([page(0, head), silence((granule - preSkip) / 48_000), page(granule, Buffer.from('audio'))]);
}

/** An MP4 `ftyp` + `moov`/`mvhd`, version 0. */
function m4a({ timescale = 44_100, duration = 132_300, headerOnly = false } = {}): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftypM4A ', 4, 'ascii');
  const mvhd = Buffer.alloc(8 + 100);
  mvhd.writeUInt32BE(mvhd.length, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt32BE(timescale, 8 + 12);
  mvhd.writeUInt32BE(duration, 8 + 16);
  const moov = Buffer.alloc(8);
  moov.writeUInt32BE(8 + mvhd.length, 0);
  moov.write('moov', 4, 'ascii');
  const boxes = Buffer.concat([ftyp, moov, mvhd]);
  return headerOnly ? boxes : Buffer.concat([boxes, silence(duration / timescale)]);
}

describe('audioDurationSeconds', () => {
  it('reads a WAV from its byte rate and data length', () => {
    expect(audioDurationSeconds(wav({ samples: 48_000, sampleRate: 16_000 }), 'sample.wav')).toBe(3);
    expect(audioDurationSeconds(wav({ samples: 8_000, sampleRate: 16_000 }), 'sample.wav')).toBe(0.5);
  });

  it('reads a WAV whose `data` size was never written back', () => {
    const streamed = wav({ samples: 16_000 });
    streamed.writeUInt32LE(0, 40);

    expect(audioDurationSeconds(streamed, 'stream.wav')).toBe(1);
  });

  /** The exact case the header read exists for: a VBR file names its frames. */
  it('reads an MP3 from the Xing frame count when the encoder wrote one', () => {
    // 100 frames × 1152 samples ÷ 44 100 Hz.
    expect(audioDurationSeconds(mp3({ frames: 100 }), 'speech.mp3')).toBeCloseTo(2.612, 3);
  });

  it('refuses a Xing count the file has no frames for', () => {
    // 100 frames declared in one frame's worth of bytes.
    expect(audioDurationSeconds(mp3({ frames: 100, headerOnly: true }), 'crafted.mp3')).toBeNull();
  });

  it('reads a constant-bitrate MP3 from its frame size, past an ID3 tag', () => {
    const cbr = audioDurationSeconds(mp3(), 'speech.mp3');
    const tagged = audioDurationSeconds(mp3({ id3: true }), 'speech.mp3');

    // Ten frames of 1152 samples at 44.1 kHz.
    expect(cbr).toBeCloseTo(0.261, 2);
    expect(tagged).toBeCloseTo(cbr as number, 2);
  });

  it('reads a FLAC from STREAMINFO, past the channel and bit-depth fields', () => {
    expect(audioDurationSeconds(flac({ totalSamples: 88_200 }), 'speech.flac')).toBe(2);
    expect(audioDurationSeconds(flac({ totalSamples: 441_000, sampleRate: 44_100 }), 'speech.flac')).toBe(10);
    // The same block with every other field at a different setting still reads
    // the same duration — the sample count is not where the neighbours are.
    expect(audioDurationSeconds(flac({ totalSamples: 88_200, channels: 1, bitsPerSample: 24 }), 'speech.flac')).toBe(2);
  });

  it('reads the top nibble of the 36-bit sample count, given bytes that could hold it', () => {
    const long = Buffer.concat([
      flac({ totalSamples: 2 ** 32 + 44_100, headerOnly: true }),
      Buffer.alloc(30 * 1024 * 1024),
    ]);

    expect(audioDurationSeconds(long, 'speech.flac')).toBeCloseTo(97_392.549, 3);
  });

  it('reads an Ogg Opus from its last granule, less the pre-skip', () => {
    // 96 000 granules at 48 kHz, minus 312 samples of pre-skip, reported to the
    // millisecond — which is the finest figure the meter or the console uses.
    expect(audioDurationSeconds(oggOpus(), 'speech.ogg')).toBe(1.994);
  });

  it('reads an M4A from mvhd', () => {
    expect(audioDurationSeconds(m4a(), 'voice.m4a')).toBe(3);
  });

  /**
   * The extension picks the first reader, the magic decides. The extension is
   * the one part of an upload nobody validates, so a FLAC called `.mp3` has to
   * read as the FLAC it is rather than as a frame scan over its metadata.
   */
  it('goes by the magic bytes, not by the name', () => {
    expect(audioDurationSeconds(flac({ totalSamples: 88_200 }), 'misnamed.mp3')).toBe(2);
    expect(audioDurationSeconds(wav({ samples: 16_000 }), null)).toBe(1);
  });

  it('answers null for a container it does not know, and for a truncated header', () => {
    expect(audioDurationSeconds(Buffer.from('not audio at all'), 'speech.webm')).toBeNull();
    expect(audioDurationSeconds(wav().subarray(0, 20), 'speech.wav')).toBeNull();
    expect(audioDurationSeconds(Buffer.alloc(0), 'speech.wav')).toBeNull();
  });

  /**
   * A truncated container must read as "no duration" rather than throw: this
   * runs inside the gateway with a metering row already open, so an exception
   * here is a 500 on a request the client is waiting on.
   */
  it('answers null rather than throwing on a header cut short mid-field', () => {
    const containers = [
      m4a({ headerOnly: true }),
      m4a({ timescale: 1_000, duration: 3_000, headerOnly: true }),
      flac({ headerOnly: true }),
      oggOpus({ headerOnly: true }),
      wav({ samples: 16_000 }),
      mp3(),
    ];
    for (const whole of containers) {
      for (let length = 0; length < whole.length; length += 1) {
        expect(() => audioDurationSeconds(whole.subarray(0, length), null)).not.toThrow();
      }
    }
  });

  /**
   * The fields these readers trust are chosen by whoever posted the file, and
   * this path decides what a request is billed. A kilobyte claiming nine hours
   * of audio is not a recording.
   */
  it('refuses a duration the uploaded bytes could not possibly hold', () => {
    // Four billion samples declared in a 42-byte file.
    expect(audioDurationSeconds(flac({ totalSamples: 2 ** 32, headerOnly: true }), 'crafted.flac')).toBeNull();
    expect(audioDurationSeconds(oggOpus({ granule: 48_000 * 100_000, headerOnly: true }), 'crafted.ogg')).toBeNull();
    expect(audioDurationSeconds(mp3({ frames: 10_000_000, headerOnly: true }), 'crafted.mp3')).toBeNull();
    // And a WAV whose `data` size lies about what follows it.
    const lying = wav({ samples: 16_000 });
    lying.writeUInt32LE(4_000_000_000, 40);
    expect(audioDurationSeconds(lying, 'crafted.wav')).toBe(1);
  });

  /** A zero-length recording is not a duration; the meter bills it at zero. */
  it('answers null rather than zero for an empty stream', () => {
    expect(audioDurationSeconds(flac({ totalSamples: 0 }), 'empty.flac')).toBeNull();
    expect(audioDurationSeconds(wav({ samples: 0 }), 'empty.wav')).toBeNull();
  });
});
