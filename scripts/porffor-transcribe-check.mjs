// Transcribes a recording with an installed release's paseo-transcribe and libtranscribe, through the
// stand-in that the speech worker uses. It has to be compiled into the release's folder.
//   porffor-transcribe-check <jfk.wav> <english model.gguf>
import { readFileSync } from "node:fs";
import { TranscribeModel } from "../native/transcribe/porffor.ts";

const wav = readFileSync(process.argv[2]);
const data = wav.subarray(wav.indexOf("data") + 8);
const pcm = new Float32Array(data.length >> 1);
for (let i = 0; i < pcm.length; i++) pcm[i] = data.readInt16LE(i * 2) / 32768;

for (const backend of ["auto", "cpu"]) {
  const model = await TranscribeModel.load(process.argv[3], { backend });
  const { text } = await model.transcribe(pcm, { language: "en" });
  model.dispose();
  console.log(`${backend}: ${text}`);
  if (!text.toLowerCase().includes("ask not what your country")) throw new Error(`wrong text on ${backend}`);
}
