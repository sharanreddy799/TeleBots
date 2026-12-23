import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const VOICE = 5;

/** Sample rate the speech models listen at. */
export const HEARD_RATE = 16_000;

/** Turns text into speech and speech into text on this computer. Nothing is sent anywhere. */
export class Speech {
  /** Returns null if the models are not installed, so the browser page can work without them. */
  static async load(dir) {
    const file = (name) => join(dir, name);
    if (!existsSync(file('tts/model.fp16.onnx'))) return null;
    const { default: sherpa } = await import('sherpa-onnx-node');
    const speech = new Speech();
    speech.sherpa = sherpa;
    speech.vadModel = file('silero_vad.onnx');
    speech.tts = await sherpa.OfflineTts.createAsync({
      model: {
        kitten: { model: file('tts/model.fp16.onnx'), voices: file('tts/voices.bin'), tokens: file('tts/tokens.txt') },
        numThreads: 2,
      },
    });
    speech.stt = await sherpa.OfflineRecognizer.createAsync({
      modelConfig: {
        moonshine: { encoder: file('stt/encoder_model.ort'), mergedDecoder: file('stt/decoder_model_merged.ort') },
        tokens: file('stt/tokens.txt'),
        numThreads: 2,
      },
    });
    return speech;
  }

  /** Returns { samples: Float32Array, sampleRate }. */
  async say(text) {
    const phonemeCodepoints = [];
    for (const sentence of splitForSpeech(text)) {
      phonemeCodepoints.push([...await phonemes(sentence)].map((c) => c.codePointAt(0)));
    }
    return this.tts.generateAsync({ text, generationConfig: { sid: VOICE, speed: 1, phonemeCodepoints } });
  }

  async transcribe(samples) {
    const stream = this.stt.createStream();
    stream.acceptWaveform({ samples, sampleRate: HEARD_RATE });
    await this.stt.decodeAsync(stream);
    return this.stt.getResult(stream).text.trim();
  }

  resampler(from, to) {
    return new this.sherpa.LinearResampler(from, to);
  }

  /** Finds where someone starts and stops talking. */
  listener() {
    return new this.sherpa.Vad({
      sileroVad: { model: this.vadModel, threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: 1.5,
        maxSpeechDuration: 30, windowSize: 512 },
      sampleRate: HEARD_RATE,
      numThreads: 1,
    }, 60);
  }
}

export function fromPcm16(buffer) {
  return Float32Array.from({ length: buffer.length >> 1 }, (_, i) => buffer.readInt16LE(i * 2) / 32768);
}

export function toPcm16(samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), i * 2));
  return data;
}

/** The voice model takes about 500 phonemes at a time, so long sentences are cut at a space. */
export function splitForSpeech(text) {
  return text.match(/[^.!?\n]+(?:[.!?](?!\s|$)[^.!?\n]*)*[.!?]*/g)
    ?.flatMap((sentence) => sentence.trim().match(/.{1,250}(?:\s|$)|\S{250}/g) ?? [])
    .map((s) => s.trim()).filter(Boolean) ?? [];
}

/** espeak-ng drops punctuation, but the voice model needs it for pauses and tone. */
async function phonemes(sentence) {
  const parts = await Promise.all(sentence.split(/(?<=[,;:.!?])\s+/).map(async (part) => {
    const mark = /[,;:.!?]$/.exec(part)?.[0] ?? '';
    const { stdout } = await run('espeak-ng', ['-q', '--ipa', '-v', 'en-us', '--', part]);
    return stdout.trim().replace(/\s*\n\s*/g, ' ') + mark;
  }));
  return parts.join(' ');
}
