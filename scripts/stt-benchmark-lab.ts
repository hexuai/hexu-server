#!/usr/bin/env bun
/**
 * Head-to-head transcription benchmark lab:
 * sherpa-onnx v2.0.4 (CPU) vs transcribe.cpp v0.6.0 (CPU & Vulkan GPU)
 * across Parakeet v2/v3, Cohere Transcribe 2.0 Nano, Moonshine v2 / Streaming Medium,
 * and NVIDIA Nemotron 3.5 ASR Streaming 0.6B.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
// Audio from the samples/ directory of transcribe.cpp v0.6.0, fetched once.
const SAMPLES_URL =
  "https://raw.githubusercontent.com/handy-computer/transcribe.cpp/fcdf11ce393741db1bf7a84c9d3b6d74c6684866/samples";
const SAMPLES = path.join(os.homedir(), ".cache/hexu/stt-samples");
const SAMPLE_SHA256: Record<string, string> = {
  "jfk.wav": "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e",
  "fleurs-en.wav": "7835bd6ffb54ce38a2a9bcde3905ba424faed94d50a474f21a9cbe9209b869df",
  "dots.wav": "9ee00cc1b837d6c5c554b3ff491b3c48609849bff875a9d5ae35a57c17fbceeb",
  "turn-complete-en.wav": "7d6837f2718d37b14722d30f8052b6523b654c064b29601d595cf551feaf671d",
  "product-names.wav": "fdaf78bad5c6a04424c7d7a699babced0992dc4619ecb7897bdf6c7b1ab79eda",
  "sava-speech.wav": "d0b371e2ff7de469ac4f97e1b70e293b59b75c2c0c28fa4d79a6a12986a349fe",
  "silence.wav": "11e86c545f047216cd616baa1efe68dc1507651021837de51a793b355ac871f8",
  "noise.wav": "982628c8a1292646e1ef156fb1588e609e62fb7aafada81045a291e6814998bb",
  "fleurs-de.wav": "5ced4640ec223bd9f59601722534acbb2f47087c71167529c513741a86cdae01",
  "fleurs-es.wav": "24624100418fb70f3947df1912c4b64c6a7ae67a84936c98e3eb9e0162055a6f",
  "fleurs-fr.wav": "f3bcc73d77ba26bb9c312383cc1a56a84a2c3a8eaa93ff321783c2353c6f9790",
  "fleurs-ja.wav": "26b6cd491b5d52cf05d89207cb88499cdaba89749aebc29c8f216e834e3d9071",
  "fleurs-zh.wav": "5214e16584b6498ddbd22f321738c0f62b19117ab1880b21e405fba983986b6a",
};
const MODELS = path.join(os.homedir(), ".paseo/models/local-speech");
const WORK_DIR = "/tmp/stt-bench-lab";
const AUDIO_DIR = path.join(WORK_DIR, "audio");
const WORKER_SCRIPT = path.join(ROOT, "scripts/stt-bench-worker.mjs");
const RESULTS_JSON = path.join(WORK_DIR, "results.json");
const REPORT_MD = path.join(ROOT, "docs/research/transcription-benchmark.md");

const JFK_REF =
  "And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country.";
const FLEURS_EN_REF =
  "However, due to the slow communication channels, styles in the West could lag behind by 25 to 30 years.";
const DOTS_REF =
  "Of course, it was impossible to connect the dots looking forward when I was in college, but it was very, very clear looking backwards ten years later. Again, you can't connect the dots looking forward. You can only connect them looking backwards. So you have to trust that the dots will somehow connect in your future. You have to trust in something, your gut, destiny, life, karma, whatever, because believing that the dots will connect down the road will give you the confidence to follow your heart, even when it leads you off the well-worn path. And that will make all the difference.";

interface ClipSpec {
  id: string;
  category: "clean" | "speed" | "noise" | "torture" | "hallucination" | "multilingual";
  label: string;
  path: string;
  ref?: string;
  language?: string;
  repeat?: number;
  measureStreaming?: boolean;
}

interface RunnerSpec {
  id: string;
  label: string;
  runtime: "sherpa-onnx" | "transcribe-cpp";
  deviceLabel: string;
  modelName: string;
  multilingual: boolean;
  // sherpa fields
  family?: "transducer" | "online_transducer" | "cohere_transcribe" | "moonshine_v2";
  modelDir?: string;
  encoder?: string;
  decoder?: string;
  joiner?: string;
  mergedDecoder?: string;
  tokens?: string;
  featureDim?: number;
  threads?: number;
  // transcribe.cpp fields
  modelPath?: string;
  device?: "cpu" | "gpu";
}

function runCmd(cmd: string, args: string[], timeoutMs = 600_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timeout after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} failed (${code}): ${stderr.slice(-800)}`));
    });
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).size > 0;
  } catch {
    return false;
  }
}

async function ffmpegGen(outPath: string, args: string[]): Promise<string> {
  if (await exists(outPath)) return outPath;
  await runCmd("ffmpeg", ["-y", "-loglevel", "error", ...args, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", outPath]);
  return outPath;
}

function readWavRms(wavPath: string): Promise<number> {
  return readFile(wavPath).then((buf) => {
    let offset = 12;
    let dataStart = 44;
    let dataSize = buf.length - 44;
    while (offset + 8 <= buf.length) {
      const id = buf.toString("ascii", offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === "data") {
        dataStart = offset + 8;
        dataSize = Math.min(size, buf.length - dataStart);
        break;
      }
      offset += 8 + size + (size % 2);
    }
    const n = Math.floor(dataSize / 2);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const s = buf.readInt16LE(dataStart + i * 2) / 32768;
      sum += s * s;
    }
    return Math.sqrt(sum / Math.max(1, n));
  });
}

async function generateNoisyWav(srcPath: string, outPath: string, snrDb: number): Promise<string> {
  if (await exists(outPath)) return outPath;
  const sigRms = await readWavRms(srcPath);
  // Pink noise from anoisesrc=c=pink:a=1.0 has RMS ≈ 0.28; calibrate exact gain via measured noise RMS
  const noiseBase = path.join(AUDIO_DIR, "_pink_noise_12s.wav");
  await ffmpegGen(noiseBase, ["-f", "lavfi", "-i", "anoisesrc=c=pink:r=16000:d=12:s=42:a=0.5"]);
  const noiseRms = await readWavRms(noiseBase);
  const targetNoiseRms = sigRms / Math.pow(10, snrDb / 20);
  const gain = targetNoiseRms / Math.max(1e-6, noiseRms);
  await ffmpegGen(outPath, [
    "-i",
    srcPath,
    "-i",
    noiseBase,
    "-filter_complex",
    `[1:a]volume=${gain.toFixed(6)}[n];[0:a][n]amix=inputs=2:duration=first:normalize=0`,
  ]);
  return outPath;
}

// Normalize text for WER/CER (strip punctuation, lowercase, normalize simple number words)
const NUMBER_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  twenty: "20", thirty: "30",
};

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => NUMBER_WORDS[w] ?? w);
}

function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  const m = a.length;
  const n = b.length;
  const dp = new Array<number>((m + 1) * (n + 1)).fill(0);
  for (let i = 0; i <= m; i++) dp[i * (n + 1)] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i * (n + 1) + j] = Math.min(
        dp[(i - 1) * (n + 1) + j] + 1,
        dp[i * (n + 1) + (j - 1)] + 1,
        dp[(i - 1) * (n + 1) + (j - 1)] + cost,
      );
    }
  }
  return dp[m * (n + 1) + n];
}

function computeWer(ref: string, hyp: string): number {
  const r = normalizeWords(ref);
  const h = normalizeWords(hyp);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  return editDistance(r, h) / r.length;
}

function computeCer(ref: string, hyp: string): number {
  const r = normalizeWords(ref).join(" ").split("");
  const h = normalizeWords(hyp).join(" ").split("");
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  return editDistance(r, h) / r.length;
}

async function fetchSamples(): Promise<void> {
  await mkdir(SAMPLES, { recursive: true });
  for (const [name, sha256] of Object.entries(SAMPLE_SHA256)) {
    const file = Bun.file(path.join(SAMPLES, name));
    const hash = (data: ArrayBuffer) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
    if ((await file.exists()) && hash(await file.arrayBuffer()) === sha256) continue;
    const res = await fetch(`${SAMPLES_URL}/${name}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const data = await res.arrayBuffer();
    if (hash(data) !== sha256) throw new Error(`${name}: SHA-256 mismatch`);
    await Bun.write(file, data);
  }
}

async function prepareClips(): Promise<ClipSpec[]> {
  await fetchSamples();
  await mkdir(AUDIO_DIR, { recursive: true });
  const jfk = path.join(SAMPLES, "jfk.wav");
  const fleursEn = path.join(SAMPLES, "fleurs-en.wav");
  const dots = path.join(SAMPLES, "dots.wav");
  const turnShort = path.join(SAMPLES, "turn-complete-en.wav");
  const productNames = path.join(SAMPLES, "product-names.wav");
  const savaStreet = path.join(SAMPLES, "sava-speech.wav");
  const silence = path.join(SAMPLES, "silence.wav");
  const noise = path.join(SAMPLES, "noise.wav");

  const clips: ClipSpec[] = [
    // A. Clean baseline (repeated 3x for warm p50 timing)
    { id: "clean_jfk", category: "clean", label: "JFK 11s (Clean)", path: jfk, ref: JFK_REF, repeat: 3, measureStreaming: true },
    { id: "clean_fleurs_en", category: "clean", label: "FLEURS EN 10.6s (Clean)", path: fleursEn, ref: FLEURS_EN_REF, repeat: 3 },
    { id: "clean_dots_35s", category: "clean", label: "Jobs Dots 35.3s (Long)", path: dots, ref: DOTS_REF, repeat: 2 },
    { id: "clean_turn_3s", category: "clean", label: "Short Utterance 3.6s", path: turnShort, repeat: 3 },
    { id: "clean_products_56s", category: "clean", label: "Tech Product Names 56.1s", path: productNames, repeat: 1 },
  ];

  // B. Gradual speed ramp on JFK (pitch-preserving atempo)
  const speeds: Array<[string, string, string]> = [
    ["speed_0.75x", "0.75x (Slow)", "atempo=0.75"],
    ["speed_1.25x", "1.25x (Brisk)", "atempo=1.25"],
    ["speed_1.50x", "1.50x (Fast)", "atempo=1.5"],
    ["speed_1.75x", "1.75x (Very Fast)", "atempo=1.75"],
    ["speed_2.00x", "2.00x (2x Podcast)", "atempo=2.0"],
    ["speed_2.25x", "2.25x (Extreme)", "atempo=1.5,atempo=1.5"],
  ];
  for (const [id, label, filter] of speeds) {
    const out = await ffmpegGen(path.join(AUDIO_DIR, `${id}.wav`), ["-i", jfk, "-af", filter]);
    clips.push({ id, category: "speed", label, path: out, ref: JFK_REF, repeat: 1 });
  }

  // C. Calibrated pink-noise SNR sweep on JFK
  for (const snr of [20, 10, 5, 0, -5]) {
    const id = snr >= 0 ? `noise_${snr}db` : `noise_neg${Math.abs(snr)}db`;
    const out = await generateNoisyWav(jfk, path.join(AUDIO_DIR, `${id}.wav`), snr);
    clips.push({ id, category: "noise", label: `Pink Noise ${snr >= 0 ? "+" : ""}${snr} dB SNR`, path: out, ref: JFK_REF, repeat: 1 });
  }

  // D. Creative acoustic torture suite
  const bandpass = await ffmpegGen(path.join(AUDIO_DIR, "torture_bandpass.wav"), [
    "-i", jfk, "-af", "highpass=f=300,lowpass=f=3400",
  ]);
  const reverb = await ffmpegGen(path.join(AUDIO_DIR, "torture_reverb.wav"), [
    "-i", jfk, "-af", "aecho=0.8:0.88:45|90:0.42|0.28",
  ]);
  const quiet = await ffmpegGen(path.join(AUDIO_DIR, "torture_quiet_m24db.wav"), [
    "-i", jfk, "-af", "volume=-24dB",
  ]);
  const clipped = await ffmpegGen(path.join(AUDIO_DIR, "torture_clipped.wav"), [
    "-i", jfk, "-af", "volume=18dB",
  ]);
  // Combo: 1.4x speed + bandpass + reverb + +10dB pink noise
  const comboBase = await ffmpegGen(path.join(AUDIO_DIR, "_combo_base.wav"), [
    "-i", jfk, "-af", "atempo=1.4,highpass=f=300,lowpass=f=3400,aecho=0.8:0.88:35|70:0.35|0.22",
  ]);
  const combo = await generateNoisyWav(comboBase, path.join(AUDIO_DIR, "torture_combo.wav"), 10);

  clips.push(
    { id: "torture_bandpass", category: "torture", label: "Bluetooth HFP Bandpass (300-3400Hz)", path: bandpass, ref: JFK_REF },
    { id: "torture_reverb", category: "torture", label: "Echoey Conference Room Reverb", path: reverb, ref: JFK_REF },
    { id: "torture_quiet", category: "torture", label: "Quiet / Far-Field (-24 dB)", path: quiet, ref: JFK_REF },
    { id: "torture_clipped", category: "torture", label: "Clipped / Overdriven Mic (+18 dB)", path: clipped, ref: JFK_REF },
    { id: "torture_combo", category: "torture", label: "Combo (1.4x + 10dB Noise + Reverb + BT)", path: combo, ref: JFK_REF },
    { id: "torture_real_street", category: "torture", label: "Real Human Speech + Street Noise (22.9s)", path: savaStreet },
  );

  // E. Hallucination tests (pure silence & pure noise)
  clips.push(
    { id: "halluc_silence", category: "hallucination", label: "Digital Silence (8.0s)", path: silence, ref: "" },
    { id: "halluc_noise", category: "hallucination", label: "Pure Ambient Noise (15.0s)", path: noise, ref: "" },
  );

  // F. Multilingual auto-detect clips (tested on multilingual models without language hint)
  clips.push(
    { id: "ml_de", category: "multilingual", label: "German (FLEURS, auto)", path: path.join(SAMPLES, "fleurs-de.wav") },
    { id: "ml_es", category: "multilingual", label: "Spanish (FLEURS, auto)", path: path.join(SAMPLES, "fleurs-es.wav") },
    { id: "ml_fr", category: "multilingual", label: "French (FLEURS, auto)", path: path.join(SAMPLES, "fleurs-fr.wav") },
    { id: "ml_ja", category: "multilingual", label: "Japanese (FLEURS, auto)", path: path.join(SAMPLES, "fleurs-ja.wav") },
    { id: "ml_zh", category: "multilingual", label: "Mandarin (FLEURS, auto)", path: path.join(SAMPLES, "fleurs-zh.wav") },
  );

  return clips;
}

function buildRunners(): RunnerSpec[] {
  return [
    // --- sherpa-onnx v2.0.4 (CPU) ---
    {
      id: "sherpa-parakeet-v2-2t",
      label: "sherpa-onnx / Parakeet v2 (2t default)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (2t)",
      modelName: "Parakeet v2",
      multilingual: false,
      family: "transducer",
      modelDir: path.join(MODELS, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      joiner: "joiner.int8.onnx",
      tokens: "tokens.txt",
      threads: 2,
    },
    {
      id: "sherpa-parakeet-v2-4t",
      label: "sherpa-onnx / Parakeet v2 (4t)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (4t)",
      modelName: "Parakeet v2",
      multilingual: false,
      family: "transducer",
      modelDir: path.join(MODELS, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      joiner: "joiner.int8.onnx",
      tokens: "tokens.txt",
      threads: 4,
    },
    {
      id: "sherpa-parakeet-v3-4t",
      label: "sherpa-onnx / Parakeet v3 (4t)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (4t)",
      modelName: "Parakeet v3",
      multilingual: true,
      family: "transducer",
      modelDir: path.join(MODELS, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      joiner: "joiner.int8.onnx",
      tokens: "tokens.txt",
      threads: 4,
    },
    {
      id: "sherpa-cohere-nano-4t",
      label: "sherpa-onnx / Cohere 2.0 Nano (4t)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (4t)",
      modelName: "Cohere 2.0 Nano",
      multilingual: true,
      family: "cohere_transcribe",
      modelDir: path.join(MODELS, "sherpa-onnx-cohere-transcribe-2.0-nano-int8"),
      encoder: "cohere-encoder.int8.onnx",
      decoder: "cohere-decoder.int8.onnx",
      tokens: "tokens.txt",
      threads: 4,
    },
    {
      id: "sherpa-nemotron-3.5-4t",
      label: "sherpa-onnx / Nemotron 3.5 560ms (4t)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (4t)",
      modelName: "Nemotron 3.5 Streaming",
      multilingual: true,
      family: "online_transducer",
      modelDir: path.join(MODELS, "sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11"),
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      joiner: "joiner.int8.onnx",
      tokens: "tokens.txt",
      featureDim: 128,
      threads: 4,
    },
    {
      id: "sherpa-moonshine-v2-base-4t",
      label: "sherpa-onnx / Moonshine v2 Base (4t)",
      runtime: "sherpa-onnx",
      deviceLabel: "CPU (4t)",
      modelName: "Moonshine v2 Base",
      multilingual: false,
      family: "moonshine_v2",
      modelDir: path.join(MODELS, "sherpa-onnx-moonshine-base-en-quantized-2026-02-27"),
      encoder: "encoder_model.ort",
      mergedDecoder: "decoder_model_merged.ort",
      tokens: "tokens.txt",
      threads: 4,
    },

    // --- transcribe.cpp v0.6.0 (CPU) ---
    {
      id: "tcpp-cpu-parakeet-v2",
      label: "transcribe.cpp CPU / Parakeet v2 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "CPU",
      modelName: "Parakeet v2",
      multilingual: false,
      modelPath: path.join(MODELS, "gguf-parakeet-tdt-0.6b-v2-q8/parakeet-tdt-0.6b-v2-Q8_0.gguf"),
      device: "cpu",
    },
    {
      id: "tcpp-cpu-parakeet-v3",
      label: "transcribe.cpp CPU / Parakeet v3 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "CPU",
      modelName: "Parakeet v3",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-parakeet-tdt-0.6b-v3-q8/parakeet-tdt-0.6b-v3-Q8_0.gguf"),
      device: "cpu",
    },
    {
      id: "tcpp-cpu-cohere-nano",
      label: "transcribe.cpp CPU / Cohere 2.0 Nano Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "CPU",
      modelName: "Cohere 2.0 Nano",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-cohere-transcribe-2.0-nano-q8/cohere-transcribe-2.0-nano-Q8_0.gguf"),
      device: "cpu",
    },
    {
      id: "tcpp-cpu-moonshine-med",
      label: "transcribe.cpp CPU / Moonshine Streaming Med Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "CPU",
      modelName: "Moonshine Streaming Med",
      multilingual: false,
      modelPath: path.join(MODELS, "gguf-moonshine-streaming-medium-q8/moonshine-streaming-medium-Q8_0.gguf"),
      device: "cpu",
    },
    {
      id: "tcpp-cpu-nemotron-3.5",
      label: "transcribe.cpp CPU / Nemotron 3.5 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "CPU",
      modelName: "Nemotron 3.5 Streaming",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-nemotron-3.5-asr-streaming-0.6b-q8/nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf"),
      device: "cpu",
    },

    // --- transcribe.cpp v0.6.0 (Vulkan0 GPU: RX 7900 XTX) ---
    {
      id: "tcpp-gpu-parakeet-v2",
      label: "transcribe.cpp Vulkan / Parakeet v2 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "Vulkan GPU",
      modelName: "Parakeet v2",
      multilingual: false,
      modelPath: path.join(MODELS, "gguf-parakeet-tdt-0.6b-v2-q8/parakeet-tdt-0.6b-v2-Q8_0.gguf"),
      device: "gpu",
    },
    {
      id: "tcpp-gpu-parakeet-v3",
      label: "transcribe.cpp Vulkan / Parakeet v3 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "Vulkan GPU",
      modelName: "Parakeet v3",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-parakeet-tdt-0.6b-v3-q8/parakeet-tdt-0.6b-v3-Q8_0.gguf"),
      device: "gpu",
    },
    {
      id: "tcpp-gpu-cohere-nano",
      label: "transcribe.cpp Vulkan / Cohere 2.0 Nano Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "Vulkan GPU",
      modelName: "Cohere 2.0 Nano",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-cohere-transcribe-2.0-nano-q8/cohere-transcribe-2.0-nano-Q8_0.gguf"),
      device: "gpu",
    },
    {
      id: "tcpp-gpu-moonshine-med",
      label: "transcribe.cpp Vulkan / Moonshine Streaming Med Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "Vulkan GPU",
      modelName: "Moonshine Streaming Med",
      multilingual: false,
      modelPath: path.join(MODELS, "gguf-moonshine-streaming-medium-q8/moonshine-streaming-medium-Q8_0.gguf"),
      device: "gpu",
    },
    {
      id: "tcpp-gpu-nemotron-3.5",
      label: "transcribe.cpp Vulkan / Nemotron 3.5 Q8",
      runtime: "transcribe-cpp",
      deviceLabel: "Vulkan GPU",
      modelName: "Nemotron 3.5 Streaming",
      multilingual: true,
      modelPath: path.join(MODELS, "gguf-nemotron-3.5-asr-streaming-0.6b-q8/nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf"),
      device: "gpu",
    },
  ];
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${Math.round(v)} ms`;
}

function fmtXrt(durationSec: number, ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return `${(durationSec / (ms / 1000)).toFixed(1)}x`;
}

async function main() {
  console.log("Preparing audio stress-test suite...");
  const clips = await prepareClips();
  const runners = buildRunners();
  console.log(`Prepared ${clips.length} clips, running ${runners.length} model configurations...`);

  const allRuns: Array<{
    spec: RunnerSpec;
    ok: boolean;
    error?: string;
    data?: {
      loadMs: number;
      rssAfterLoadMb: number;
      peakRssMb: number;
      backendUsed: string;
      supportsStreaming?: boolean;
      results: Array<{
        id: string;
        durationSec: number;
        text: string;
        detectedLanguage?: string;
        coldMs: number;
        warmMs: number;
        allMs: number[];
        streamingTtftMs: number | null;
      }>;
    };
  }> = [];

  for (const spec of runners) {
    const targetClips = clips.filter((c) => c.category !== "multilingual" || spec.multilingual);
    const reqPath = path.join(WORK_DIR, `req-${spec.id}.json`);
    await writeFile(reqPath, JSON.stringify({ spec, clips: targetClips }));
    console.log(`-> Running ${spec.label} (${targetClips.length} clips)...`);
    const t0 = performance.now();
    try {
      const { stdout } = await runCmd("node", [WORKER_SCRIPT, reqPath], 600_000);
      const data = JSON.parse(stdout);
      const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
      const jfkRes = data.results.find((r: { id: string }) => r.id === "clean_jfk");
      const jfkWer = jfkRes ? computeWer(JFK_REF, jfkRes.text) : null;
      console.log(
        `   OK in ${elapsed}s | load=${Math.round(data.loadMs)}ms | jfk warm=${Math.round(jfkRes?.warmMs ?? 0)}ms (${fmtXrt(jfkRes?.durationSec ?? 11, jfkRes?.warmMs ?? 1)}) | jfk WER=${fmtPct(jfkWer)} | peakRSS=${Math.round(data.peakRssMb)}MB`,
      );
      allRuns.push({ spec, ok: true, data });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`   FAILED: ${msg}`);
      allRuns.push({ spec, ok: false, error: msg });
    }
  }

  await writeFile(RESULTS_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), clips, runs: allRuns }, null, 2));

  // Build markdown report
  const clipById = new Map(clips.map((c) => [c.id, c]));
  const lines: string[] = [];
  lines.push("# Transcription Benchmark Lab: `sherpa-onnx` v2.0.4 vs `transcribe.cpp` v0.6.0");
  lines.push("");
  lines.push("## Test Environment & Methodology");
  lines.push("");
  lines.push("- **Host CPU**: AMD Ryzen 9 9950X (16 cores / 32 threads)");
  lines.push("- **Host GPU**: AMD Radeon RX 7900 XTX 24 GB (Vulkan 1.4.370 / RADV NAVI31)");
  lines.push("- **Runtimes**:");
  lines.push("  - `sherpa-onnx-node` **v2.0.4** (ONNX Runtime CPU)");
  lines.push("  - `transcribe-cpp` **v0.6.0** (GGML CPU & Vulkan0 GPU)");
  lines.push("- **Isolation**: Each `(runtime, model, device)` ran in a fresh Node.js subprocess to isolate cold model load time and Peak RSS (`VmHWM`).");
  lines.push("- **Scoring**: Case- and punctuation-normalized Word Error Rate (**WER**, lower is better) across clean speech, pitch-preserving speed ramps (`0.75x`–`2.25x`), calibrated pink-noise SNR sweeps (`+20 dB` to `-5 dB`), real-world acoustic torture filters, silence/noise hallucination checks, and multilingual auto-detection.");
  lines.push("");

  // 1. Headline Summary Table
  lines.push("## 1. Overall Head-to-Head Summary");
  lines.push("");
  lines.push("| Configuration | Runtime | Device | Load | JFK Warm | JFK xRT | Dots 35s | Clean Avg WER | Speed Avg WER (0.75–2.0x) | Noise Avg WER (20–0dB) | Torture Avg WER | Silence Halluc | Stream TTFT | Peak RSS |");
  lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|");

  const speedIds = ["speed_0.75x", "speed_1.25x", "speed_1.50x", "speed_1.75x", "speed_2.00x"];
  const noiseIds = ["noise_20db", "noise_10db", "noise_5db", "noise_0db"];
  const tortureIds = ["torture_bandpass", "torture_reverb", "torture_quiet", "torture_clipped", "torture_combo"];
  const cleanScoredIds = ["clean_jfk", "clean_fleurs_en", "clean_dots_35s"];

  for (const run of allRuns) {
    if (!run.ok || !run.data) {
      lines.push(`| ${run.spec.label} | ${run.spec.runtime} | ${run.spec.deviceLabel} | ERR | — | — | — | — | — | — | — | — | — | — |`);
      continue;
    }
    const byId = new Map(run.data.results.map((r) => [r.id, r]));
    const avgWer = (ids: string[]) => {
      const vals = ids
        .map((id) => {
          const r = byId.get(id);
          const ref = clipById.get(id)?.ref;
          return r && ref !== undefined ? computeWer(ref, r.text) : null;
        })
        .filter((v): v is number => v !== null);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const jfk = byId.get("clean_jfk");
    const dots = byId.get("clean_dots_35s");
    const sil = byId.get("halluc_silence");
    const silStatus = !sil ? "—" : sil.text.trim() === "" ? "Clean (`\"\"`)" : `Halluc (${sil.text.trim().length}ch)`;
    lines.push(
      `| **${run.spec.label}** | ${run.spec.runtime} | ${run.spec.deviceLabel} | ${fmtMs(run.data.loadMs)} | ${fmtMs(jfk?.warmMs)} | ${jfk ? fmtXrt(jfk.durationSec, jfk.warmMs) : "—"} | ${fmtMs(dots?.warmMs)} | ${fmtPct(avgWer(cleanScoredIds))} | ${fmtPct(avgWer(speedIds))} | ${fmtPct(avgWer(noiseIds))} | ${fmtPct(avgWer(tortureIds))} | ${silStatus} | ${fmtMs(jfk?.streamingTtftMs)} | ${Math.round(run.data.peakRssMb)} MB |`,
    );
  }
  lines.push("");

  // 2. Speed Ramp Breakdown
  lines.push("## 2. Gradual Speed Ramp (WER on JFK 11s, Pitch-Preserving `atempo`)");
  lines.push("");
  lines.push("| Configuration | 0.75x | 1.00x (Clean) | 1.25x | 1.50x | 1.75x | 2.00x | 2.25x |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const run of allRuns) {
    if (!run.ok || !run.data) continue;
    const byId = new Map(run.data.results.map((r) => [r.id, r]));
    const cell = (id: string) => {
      const r = byId.get(id);
      return r ? fmtPct(computeWer(JFK_REF, r.text)) : "—";
    };
    lines.push(
      `| ${run.spec.label} | ${cell("speed_0.75x")} | ${cell("clean_jfk")} | ${cell("speed_1.25x")} | ${cell("speed_1.50x")} | ${cell("speed_1.75x")} | ${cell("speed_2.00x")} | ${cell("speed_2.25x")} |`,
    );
  }
  lines.push("");

  // 3. Noise SNR Sweep Breakdown
  lines.push("## 3. Pink-Noise SNR Sweep (WER on JFK 11s)");
  lines.push("");
  lines.push("| Configuration | Clean | +20 dB | +10 dB | +5 dB | 0 dB | -5 dB |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const run of allRuns) {
    if (!run.ok || !run.data) continue;
    const byId = new Map(run.data.results.map((r) => [r.id, r]));
    const cell = (id: string) => {
      const r = byId.get(id);
      return r ? fmtPct(computeWer(JFK_REF, r.text)) : "—";
    };
    lines.push(
      `| ${run.spec.label} | ${cell("clean_jfk")} | ${cell("noise_20db")} | ${cell("noise_10db")} | ${cell("noise_5db")} | ${cell("noise_0db")} | ${cell("noise_neg5db")} |`,
    );
  }
  lines.push("");

  // 4. Acoustic Torture & Hallucination Matrix
  lines.push("## 4. Acoustic Torture & Hallucination Gate");
  lines.push("");
  lines.push("| Configuration | BT Bandpass | Room Reverb | Quiet (-24dB) | Clipped (+18dB) | Combo (1.4x+10dB+Rev+BT) | Silence (8s) | Pure Noise (15s) |");
  lines.push("|---|---:|---:|---:|---:|---:|---|---|");
  for (const run of allRuns) {
    if (!run.ok || !run.data) continue;
    const byId = new Map(run.data.results.map((r) => [r.id, r]));
    const werCell = (id: string) => {
      const r = byId.get(id);
      return r ? fmtPct(computeWer(JFK_REF, r.text)) : "—";
    };
    const rawCell = (id: string) => {
      const t = byId.get(id)?.text.trim() ?? "";
      return t === "" ? "`\"\"`" : `\`${t.slice(0, 42).replace(/`/g, "'")}${t.length > 42 ? "…" : ""}\``;
    };
    lines.push(
      `| ${run.spec.label} | ${werCell("torture_bandpass")} | ${werCell("torture_reverb")} | ${werCell("torture_quiet")} | ${werCell("torture_clipped")} | ${werCell("torture_combo")} | ${rawCell("halluc_silence")} | ${rawCell("halluc_noise")} |`,
    );
  }
  lines.push("");

  // 5. Latency Scaling by Utterance Length
  lines.push("## 5. Latency Scaling (Short 3.6s -> Medium 11s -> Long 35.3s -> Tech 56.1s)");
  lines.push("");
  lines.push("| Configuration | Cold 1st Run (11s) | Warm 3.6s | Warm 11.0s | Warm 35.3s | Warm 56.1s | Peak xRT (56.1s) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const run of allRuns) {
    if (!run.ok || !run.data) continue;
    const byId = new Map(run.data.results.map((r) => [r.id, r]));
    const s3 = byId.get("clean_turn_3s");
    const s11 = byId.get("clean_jfk");
    const s35 = byId.get("clean_dots_35s");
    const s56 = byId.get("clean_products_56s");
    lines.push(
      `| ${run.spec.label} | ${fmtMs(s11?.coldMs)} | ${fmtMs(s3?.warmMs)} | ${fmtMs(s11?.warmMs)} | ${fmtMs(s35?.warmMs)} | ${fmtMs(s56?.warmMs)} | ${s56 ? fmtXrt(s56.durationSec, s56.warmMs) : "—"} |`,
    );
  }
  lines.push("");

  // 6. Multilingual Auto-Detect Outputs
  lines.push("## 6. Multilingual Auto-Detection Sample Outputs (No Language Hint)");
  lines.push("");
  const mlRunners = allRuns.filter((r) => r.ok && r.data && r.spec.multilingual);
  for (const [id, title] of [
    ["ml_de", "German (`fleurs-de.wav`)"],
    ["ml_es", "Spanish (`fleurs-es.wav`)"],
    ["ml_fr", "French (`fleurs-fr.wav`)"],
    ["ml_ja", "Japanese (`fleurs-ja.wav`)"],
    ["ml_zh", "Mandarin (`fleurs-zh.wav`)"],
  ] as const) {
    lines.push(`### ${title}`);
    lines.push("");
    lines.push("| Configuration | Latency | Output |");
    lines.push("|---|---:|---|");
    for (const run of mlRunners) {
      const r = run.data!.results.find((x) => x.id === id);
      if (!r) continue;
      const safe = r.text.replace(/\|/g, "\\|").replace(/\n/g, " ");
      lines.push(`| ${run.spec.label} | ${fmtMs(r.warmMs)} | ${safe || "`\"\"`"} |`);
    }
    lines.push("");
  }

  // 7. Real-World Street & Tech Names Qualitative Comparison
  lines.push("## 7. Qualitative Stress Samples");
  lines.push("");
  for (const [id, title] of [
    ["torture_combo", "Combo Torture (`1.4x` + `+10 dB` Noise + Reverb + Bluetooth Bandpass)"],
    ["noise_0db", "0 dB Pink Noise (Noise Equal to Voice)"],
    ["torture_real_street", "Real Street Ambience (`sava-speech.wav`, 22.9s)"],
    ["clean_products_56s", "Tech Product Names (`product-names.wav`, first 180 chars)"],
  ] as const) {
    lines.push(`### ${title}`);
    lines.push("");
    lines.push("| Configuration | Output |");
    lines.push("|---|---|");
    for (const run of allRuns) {
      if (!run.ok || !run.data) continue;
      const r = run.data.results.find((x) => x.id === id);
      if (!r) continue;
      const snippet = r.text.replace(/\|/g, "\\|").replace(/\n/g, " ");
      const trimmed = id === "clean_products_56s" && snippet.length > 180 ? `${snippet.slice(0, 180)}…` : snippet;
      lines.push(`| ${run.spec.label} | ${trimmed || "`\"\"`"} |`);
    }
    lines.push("");
  }

  await writeFile(REPORT_MD, lines.join("\n"));
  console.log(`\nBenchmark complete! Wrote ${REPORT_MD} and ${RESULTS_JSON}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
