#!/usr/bin/env node
// Records the latest transcribe.cpp release for a platform: its header for the shim, and the
// precompiled library's URL and SHA-256 for `hexu` in transcribe.json.
//   transcribe-release.ts <platform-arch> <out-dir>     TRANSCRIBE_TAG overrides "latest"
import { mkdir, writeFile } from "node:fs/promises";

const REPO = "handy-computer/transcribe.cpp";
const BUILDS: Record<string, string> = {
  "linux-x64": "linux-x86_64-cpu-vulkan",
  "linux-arm64": "linux-aarch64-cpu-vulkan",
  "darwin-arm64": "macos-arm64-metal",
  "darwin-x64": "macos-x86_64-cpu",
  "windows-x64": "windows-x86_64-cpu-vulkan",
};

const [platform, out] = process.argv.slice(2);
const build = BUILDS[platform];
if (!build || !out) throw new Error(`usage: transcribe-release.ts <${Object.keys(BUILDS).join("|")}> <out-dir>`);

async function get(url: string, accept: string): Promise<Response> {
  const headers: Record<string, string> = { "user-agent": "hexu-build", accept };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

const tag = process.env.TRANSCRIBE_TAG;
const release = (await (
  await get(`https://api.github.com/repos/${REPO}/releases/${tag ? `tags/${tag}` : "latest"}`, "application/vnd.github+json")
).json()) as { tag_name: string; assets: { name: string; digest: string; browser_download_url: string }[] };
const version = release.tag_name.replace(/^v/, "");
const name = `transcribe-native-${version}-${build}.tar.gz`;
const asset = release.assets.find((candidate) => candidate.name === name);
if (!asset?.digest?.startsWith("sha256:")) throw new Error(`${release.tag_name} has no ${name} with a SHA-256`);

await mkdir(`${out}/include`, { recursive: true });
const header = await get(
  `https://raw.githubusercontent.com/${REPO}/${release.tag_name}/include/transcribe.h`,
  "text/plain",
);
await writeFile(`${out}/include/transcribe.h`, await header.text());
await writeFile(
  `${out}/transcribe.json`,
  `${JSON.stringify({ version, url: asset.browser_download_url, sha256: asset.digest.slice(7) }, null, 2)}\n`,
);
console.log(`transcribe.cpp ${version} for ${platform}`);
