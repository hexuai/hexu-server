import { appendFileSync } from "node:fs";

const artifactName = process.argv[2];
const { GH_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_OUTPUT } = process.env;
if (!artifactName || !GH_TOKEN || !GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_OUTPUT) {
  throw new Error("Missing release cache lookup inputs");
}
const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions`;
const headers = { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json" };

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${url}/${path}`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GitHub release cache lookup returned HTTP ${response.status}`);
  return await response.json() as T;
}

interface ReleaseRun {
  id: number;
  head_branch: string;
}

interface CacheArtifact {
  expired: boolean;
  size_in_bytes: number;
  workflow_run?: { id: number };
}

const [{ workflow_runs }, { artifacts }] = await Promise.all([
  get<{ workflow_runs: ReleaseRun[] }>("workflows/release.yml/runs?status=success&event=push&per_page=20"),
  get<{ artifacts: CacheArtifact[] }>(`artifacts?name=${encodeURIComponent(artifactName)}&per_page=20`),
]);

const available = new Set(artifacts
  .filter((artifact) => !artifact.expired && artifact.size_in_bytes <= 1024 ** 3)
  .map((artifact) => artifact.workflow_run?.id));
const previous = workflow_runs.find((run) =>
  /^hexu-server-v\d+\.\d+\.\d+(?:-[1-9]\d*)?$/.test(run.head_branch) && available.has(run.id),
);
if (previous) {
  appendFileSync(GITHUB_OUTPUT, `run-id=${previous.id}\n`);
  console.log(`Found a bundled plugin cache from ${previous.head_branch}`);
}
