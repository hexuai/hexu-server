// The part of the `transcribe-cpp` package used by the Paseo backend, backed on Porffor by the hexu-paseo-transcribe
// program and a precompiled libtranscribe. One process holds one loaded model.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const EXE = process.platform === "win32" ? ".exe" : "";

/** One entry when the device setting is "gpu": hexu-paseo-transcribe picks the GPU itself. */
export async function getAvailableBackendsAsync() {
  return [{ deviceType: "gpu" }];
}

export class TranscribeModel {
  #child;
  #received = Buffer.alloc(0);
  #waiting = [];
  #failed;
  #stderr = "";

  static async load(path, options = {}) {
    const root = dirname(process.execPath);
    const library = join(root, "transcribe");
    if (!existsSync(library)) throw new Error("transcribe.cpp is not installed here: hexu install fetches it");
    const { version } = JSON.parse(readFileSync(join(root, "transcribe.json"), "utf8"));
    const device = options.device ? "gpu" : options.backend === "cpu" ? "cpu" : "auto";
    const model = new TranscribeModel();
    model.#start(join(root, `hexu-paseo-transcribe${EXE}`), [library, version, path, device]);
    await model.#reply();
    return model;
  }

  #start(program, args) {
    this.#child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.#child.stdout.on("data", (chunk) => {
      this.#received = Buffer.concat([this.#received, chunk]);
      this.#deliver();
    });
    // The libraries log here. The end of it explains a crash.
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr = (this.#stderr + chunk).slice(-2000);
    });
    const end = (reason) => {
      this.#failed ??= new Error(`hexu-paseo-transcribe ${reason}\n${this.#stderr}`.trim());
      this.#deliver();
    };
    this.#child.on("error", (error) => end(`did not start: ${error.message}`));
    this.#child.stdin.on("error", (error) => end(`stopped reading: ${error.message}`));
    this.#child.on("close", (code) => end(`ended with ${code}`));
  }

  /** The text of the next reply. Replies come in the order of the requests. */
  #reply() {
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#deliver();
    });
  }

  #deliver() {
    while (this.#waiting.length > 0) {
      const line = this.#received.indexOf(10);
      const [status, size] = line < 0 ? [] : this.#received.toString("utf8", 0, line).split(" ");
      const end = line + 1 + Number(size);
      if (line >= 0 && this.#received.length >= end) {
        const text = this.#received.toString("utf8", line + 1, end);
        this.#received = this.#received.subarray(end);
        const { resolve, reject } = this.#waiting.shift();
        if (status === "ok") resolve(text);
        else reject(new Error(text));
      } else if (this.#failed) {
        this.#waiting.shift().reject(this.#failed);
      } else {
        return;
      }
    }
  }

  async transcribe(pcm, options = {}) {
    if (!this.#child) throw new Error("transcribe.cpp model is disposed");
    const text = this.#reply();
    this.#child.stdin.write(`run ${pcm.length} ${options.language || "-"} ${options.nThreads || 0}\n`);
    this.#child.stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    return { text: await text };
  }

  createSession({ nThreads = 0 } = {}) {
    return { run: (pcm, options) => this.transcribe(pcm, { ...options, nThreads }), dispose() {} };
  }

  dispose() {
    this.#child?.stdin.end();
    this.#child = undefined;
  }
}
