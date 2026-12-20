import { writeFile } from 'node:fs/promises';

const rate = 22050;
const seconds = 16;
const samples = rate * seconds;
const buffer = Buffer.alloc(44 + samples * 2);
buffer.write('RIFF', 0);
buffer.writeUInt32LE(buffer.length - 8, 4);
buffer.write('WAVEfmt ', 8);
buffer.writeUInt32LE(16, 16);
buffer.writeUInt16LE(1, 20);
buffer.writeUInt16LE(1, 22);
buffer.writeUInt32LE(rate, 24);
buffer.writeUInt32LE(rate * 2, 28);
buffer.writeUInt16LE(2, 32);
buffer.writeUInt16LE(16, 34);
buffer.write('data', 36);
buffer.writeUInt32LE(samples * 2, 40);

const tau = 2 * Math.PI;
const voices = [65.41, 98, 130.81, 155.56, 196, 232.81, 261.62].map((hz, index) => ({
  pitch: Math.round(hz * seconds) / seconds,
  phase: index * 1.34,
  amplitude: 0.074 / (1 + index * 0.45),
}));

for (let i = 0; i < samples; i++) {
  const t = i / rate;
  const swell = 0.76 + 0.19 * Math.cos(tau * t / seconds);
  let value = 0;
  for (const voice of voices) {
    const modulation = 0.63 + 0.36 * Math.sin(tau * t / seconds + voice.phase);
    const phase = tau * voice.pitch * t;
    value += (Math.sin(phase) + 0.12 * Math.sin(2 * phase + voice.phase)) * voice.amplitude * modulation;
  }
  buffer.writeInt16LE(Math.round(value * swell * 32767), 44 + i * 2);
}

await writeFile(new URL('../public/assets/garden.wav', import.meta.url), buffer);
