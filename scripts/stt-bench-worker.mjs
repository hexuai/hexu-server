// Isolated Node worker for a single (runtime, model, device) benchmark run.
// Runs in-process with sherpa-onnx-node v2.0.4 or transcribe-cpp v0.6.0 so
// cold load time, per-clip inference latency, RTF, streaming TTFT, and Peak RSS
// are measured without cross-model contamination.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const paseoDir = path.resolve(process.env.HEXU_PASEO_DIR || path.join(repoRoot, "../hexu-paseo"));

function readVmHwmMb() {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const m = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
    if (m) return Number(m[1]) / 1024;
  } catch {}
  return process.memoryUsage().rss / (1024 * 1024);
}

function readRssMb() {
  return process.memoryUsage().rss / (1024 * 1024);
}

function readWavFloat32(wavPath) {
  const buf = readFileSync(wavPath);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Not a WAV file: ${wavPath}`);
  }
  let offset = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === "data") {
      dataStart = offset + 8;
      dataSize = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16 || channels !== 1) {
    throw new Error(`Unsupported WAV (${sampleRate}Hz ${channels}ch ${bitsPerSample}bit): ${wavPath}`);
  }
  const count = Math.floor(dataSize / 2);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = buf.readInt16LE(dataStart + i * 2) / 32768.0;
  }
  return { sampleRate, samples, durationSec: count / sampleRate };
}

async function runSherpa(spec, clips) {
  const sherpa = require(path.join(paseoDir, "node_modules/sherpa-onnx-node"));
  const tLoad0 = performance.now();

  let recognizer;
  const isOnline = spec.family === "online_transducer";
  if (isOnline) {
    recognizer = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: spec.featureDim ?? 128 },
      modelConfig: {
        transducer: {
          encoder: path.join(spec.modelDir, spec.encoder),
          decoder: path.join(spec.modelDir, spec.decoder),
          joiner: path.join(spec.modelDir, spec.joiner),
        },
        tokens: path.join(spec.modelDir, spec.tokens),
        numThreads: spec.threads ?? 4,
        provider: "cpu",
        debug: 0,
      },
      decodingMethod: "greedy_search",
      maxActivePaths: 4,
    });
  } else {
    let modelBlock;
    if (spec.family === "transducer") {
      modelBlock = {
        transducer: {
          encoder: path.join(spec.modelDir, spec.encoder),
          decoder: path.join(spec.modelDir, spec.decoder),
          joiner: path.join(spec.modelDir, spec.joiner),
        },
        modelType: "nemo_transducer",
      };
    } else if (spec.family === "cohere_transcribe") {
      modelBlock = {
        cohereTranscribe: {
          encoder: path.join(spec.modelDir, spec.encoder),
          decoder: path.join(spec.modelDir, spec.decoder),
          language: "",
          usePunct: 1,
          useItn: 1,
        },
      };
    } else if (spec.family === "moonshine_v2") {
      modelBlock = {
        moonshine: {
          encoder: path.join(spec.modelDir, spec.encoder),
          mergedDecoder: path.join(spec.modelDir, spec.mergedDecoder),
        },
      };
    } else {
      throw new Error(`Unknown sherpa family: ${spec.family}`);
    }
    recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        ...modelBlock,
        tokens: path.join(spec.modelDir, spec.tokens),
        numThreads: spec.threads ?? 4,
        provider: "cpu",
        debug: 0,
      },
      decodingMethod: "greedy_search",
      maxActivePaths: 4,
    });
  }
  const loadMs = performance.now() - tLoad0;
  const rssAfterLoadMb = readRssMb();

  const results = [];
  for (const clip of clips) {
    const { sampleRate, samples, durationSec } = readWavFloat32(clip.path);
    const runs = clip.repeat ?? 1;
    const runTimes = [];
    let lastText = "";
    let streamingTtftMs = null;

    for (let r = 0; r < runs; r++) {
      const t0 = performance.now();
      const stream = recognizer.createStream();
      try {
        if (clip.language && typeof stream.setOption === "function") {
          stream.setOption("language", clip.language);
        }
        if (isOnline) {
          // Simulate chunked streaming when measuring TTFT on first pass of streaming probe
          if (clip.measureStreaming && r === 0) {
            const chunkSamples = Math.round(sampleRate * 0.16);
            for (let off = 0; off < samples.length; off += chunkSamples) {
              const slice = samples.subarray(off, Math.min(off + chunkSamples, samples.length));
              stream.acceptWaveform({ sampleRate, samples: slice });
              while (recognizer.isReady(stream)) {
                recognizer.decode(stream);
                if (streamingTtftMs === null) {
                  const partial = (recognizer.getResult(stream)?.text ?? "").trim();
                  if (partial.length > 0) streamingTtftMs = performance.now() - t0;
                }
              }
            }
          } else {
            stream.acceptWaveform({ sampleRate, samples });
          }
          const tail = new Float32Array(Math.round(sampleRate * 0.4));
          stream.acceptWaveform({ sampleRate, samples: tail });
          stream.inputFinished();
          while (recognizer.isReady(stream)) {
            recognizer.decode(stream);
          }
          lastText = (recognizer.getResult(stream)?.text ?? "").trim();
        } else {
          stream.acceptWaveform({ sampleRate, samples });
          recognizer.decode(stream);
          lastText = (recognizer.getResult(stream)?.text ?? "").trim();
        }
      } finally {
        stream.free?.();
      }
      runTimes.push(performance.now() - t0);
    }

    results.push({
      id: clip.id,
      durationSec,
      text: lastText,
      coldMs: runTimes[0],
      warmMs: runTimes.length > 1 ? runTimes.slice(1).reduce((a, b) => a + b, 0) / (runTimes.length - 1) : runTimes[0],
      allMs: runTimes,
      streamingTtftMs,
    });
  }

  const peakRssMb = readVmHwmMb();
  recognizer.free?.();
  return { loadMs, rssAfterLoadMb, peakRssMb, backendUsed: `sherpa-onnx-cpu-${spec.threads ?? 4}t`, results };
}

async function runTranscribeCpp(spec, clips) {
  const mod = await import(pathToFileURL(path.join(paseoDir, "node_modules/transcribe-cpp/dist/index.js")).href);
  const devices = await mod.getAvailableBackendsAsync();
  let loadOpts;
  let backendUsed;

  if (spec.device === "cpu") {
    loadOpts = { backend: "cpu", ...(spec.threads ? { threads: spec.threads } : {}) };
    backendUsed = `transcribe.cpp-cpu`;
  } else {
    const gpu = devices.find((d) => d.deviceType === "gpu") ?? devices.find((d) => d.deviceType === "igpu");
    if (!gpu) throw new Error("No Vulkan GPU device found");
    loadOpts = { device: gpu };
    backendUsed = `transcribe.cpp-${gpu.name} (${gpu.description})`;
  }

  const tLoad0 = performance.now();
  const model = await mod.TranscribeModel.load(spec.modelPath, loadOpts);
  const loadMs = performance.now() - tLoad0;
  const rssAfterLoadMb = readRssMb();

  const supportsStreaming = Boolean(model.capabilities?.streaming);
  const results = [];

  for (const clip of clips) {
    const { sampleRate, samples, durationSec } = readWavFloat32(clip.path);
    const runs = clip.repeat ?? 1;
    const runTimes = [];
    let lastText = "";
    let lastLang = "";
    let streamingTtftMs = null;

    for (let r = 0; r < runs; r++) {
      const t0 = performance.now();
      const opts = clip.language ? { language: clip.language } : undefined;
      const res = await model.transcribe(samples, opts);
      runTimes.push(performance.now() - t0);
      lastText = (res.text ?? "").trim();
      lastLang = res.language ?? "";
    }

    if (clip.measureStreaming && supportsStreaming) {
      const session = model.createSession();
      try {
        const t0 = performance.now();
        const stream = await session.stream({ commitPolicy: "stable_prefix" });
        const chunkSamples = Math.round(sampleRate * 0.16);
        for (let off = 0; off < samples.length; off += chunkSamples) {
          const slice = new Float32Array(samples.subarray(off, Math.min(off + chunkSamples, samples.length)));
          await stream.feed(slice);
          if (streamingTtftMs === null) {
            const { committed, tentative } = stream.text;
            if ((committed + tentative).trim().length > 0) {
              streamingTtftMs = performance.now() - t0;
            }
          }
        }
        await stream.finalize();
        stream.reset();
      } catch {
        // streaming optional
      } finally {
        session.dispose();
      }
    }

    results.push({
      id: clip.id,
      durationSec,
      text: lastText,
      detectedLanguage: lastLang,
      coldMs: runTimes[0],
      warmMs: runTimes.length > 1 ? runTimes.slice(1).reduce((a, b) => a + b, 0) / (runTimes.length - 1) : runTimes[0],
      allMs: runTimes,
      streamingTtftMs,
    });
  }

  const peakRssMb = readVmHwmMb();
  model.dispose();
  return { loadMs, rssAfterLoadMb, peakRssMb, backendUsed, supportsStreaming, results };
}

async function main() {
  const payload = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const output =
    payload.spec.runtime === "sherpa-onnx"
      ? await runSherpa(payload.spec, payload.clips)
      : await runTranscribeCpp(payload.spec, payload.clips);
  process.stdout.write(JSON.stringify(output));
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
