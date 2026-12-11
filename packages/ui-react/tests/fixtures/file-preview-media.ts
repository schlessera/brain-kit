import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MiB = 1024 * 1024;
// A 16×16, ten-second blue H.264 clip, generated with ffmpeg's color source,
// libx264 at 2 fps and +faststart. The padded fixture keeps that same video.
const MP4 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANdbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAJxAAAQAAAQAA" +
  "AAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAA" +
  "Aod0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAJxAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAA" +
  "AAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAACcQAAAAAAABAAAAAAH/bWRpYQAAACBtZGhk" +
  "AAAAAAAAAAAAAAAAAABAAAACgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABqm1p" +
  "bmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAWpzdGJsAAAAonN0c2QA" +
  "AAAAAAAAAQAAAJJhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAGP//AAAALGF2Y0MBQsAK/+EAFWdCwAraewEQAAADABAAAAMAQPEiagEABGjOD8gAAAAQcGFzcAAAAAEA" +
  "AAABAAAAGHN0dHMAAAAAAAAAAQAAABQAACAAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAABQAAAAB" +
  "AAAAZHN0c3oAAAAAAAAAAAAAABQAAAJuAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAA" +
  "CQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAABRzdGNvAAAAAAAAAAEAAAONAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAA" +
  "AAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY1OC4yNC4xMDAAAAAIZnJl" +
  "ZQAAAyFtZGF0AAACUwYF//9P3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE1NyByMjkzNSA1NDVkZTJmIC0gSC4yNjQvTVBF" +
  "Ry00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAxOCAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9w" +
  "dGlvbnM6IGNhYmFjPTAgcmVmPTEgZGVibG9jaz0wOjA6MCBhbmFseXNlPTA6MCBtZT1kaWEgc3VibWU9MCBwc3k9MSBwc3lfcmQ9" +
  "MS4wMDowLjAwIG1peGVkX3JlZj0wIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFk" +
  "em9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0wIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNs" +
  "aWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50" +
  "cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0yIHNjZW5lY3V0PTAgaW50cmFfcmVmcmVzaD0w" +
  "IHJjPWNyZiBtYnRyZWU9MCBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40" +
  "MCBhcT0wAIAAAAATZYiEOhGKAAIxccAAQ8o4AAgF4AAAAAVBmiASpQAAAAVBmkATpQAAAAVBmmATpQAAAAVBmoATpQAAAAVBmqAT" +
  "pQAAAAVBmsATpQAAAAVBmuATpQAAAAVBmwATpQAAAAVBmyATpQAAAAVBm0ATpQAAAAVBm2ATpQAAAAVBm4ATpQAAAAVBm6ATpQAA" +
  "AAVBm8ATpQAAAAVBm+ATpQAAAAVBmgATpQAAAAVBmiATpQAAAAVBmkATpQAAAAVBmmATpQ==";
// A 16×16 blue PNG generated from the same color source.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNgYPhHIhrVMKph" +
  "2GoAAAvM/gFuVngMAAAAAElFTkSuQmCC";

export async function writeFilePreviewMedia(directory: string) {
  const size = 20 * MiB;
  const svgPrefix = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/><!--';
  const svgSuffix = "--></svg>";
  await writeFile(join(directory, "ithaca.svg"), svgPrefix.padEnd(size - svgSuffix.length) + svgSuffix);

  const png = Buffer.from(PNG, "base64");
  const text = Buffer.alloc(size - png.length - 12);
  text.write("Ithaca");
  text.fill(0x20, 7);
  const chunk = Buffer.alloc(12 + text.length);
  chunk.writeUInt32BE(text.length);
  chunk.write("tEXt", 4);
  chunk.set(text, 8);
  chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  await writeFile(join(directory, "ithaca.png"), Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]));

  // RIFF/WAV PCM silence. At 48 kHz stereo this has sample data beyond 25 MiB.
  const wave = Buffer.alloc(44);
  const pcmLength = 36 * MiB;
  wave.write("RIFF");
  wave.writeUInt32LE(pcmLength + 36, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(2, 22);
  wave.writeUInt32LE(48_000, 24);
  wave.writeUInt32LE(192_000, 28);
  wave.writeUInt16LE(4, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(pcmLength, 40);
  const audio = await open(join(directory, "ithaca.wav"), "w");
  try {
    await audio.write(wave);
    await audio.truncate(pcmLength + wave.length);
  } finally {
    await audio.close();
  }

  // Put the video samples beyond a sparse, valid MP4 free-space box. Update
  // the chunk offsets so Chromium can jump over the box with an HTTP range.
  const mp4 = Buffer.from(MP4, "base64");
  const freeLength = 28 * MiB;
  const mdat = mp4.indexOf("mdat") - 4;
  const stco = mp4.indexOf("stco");
  const chunks = mp4.readUInt32BE(stco + 8);
  for (let i = 0; i < chunks; i++) {
    const position = stco + 12 + i * 4;
    mp4.writeUInt32BE(mp4.readUInt32BE(position) + freeLength, position);
  }
  const free = Buffer.alloc(8);
  free.writeUInt32BE(freeLength);
  free.write("free", 4);
  const video = await open(join(directory, "ithaca.mp4"), "w");
  try {
    await video.write(mp4.subarray(0, mdat));
    await video.write(free);
    const data = mp4.subarray(mdat);
    await video.write(data, 0, data.length, mdat + freeLength);
  } finally {
    await video.close();
  }
}
