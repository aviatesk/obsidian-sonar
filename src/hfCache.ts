import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';

// Models live in the Hugging Face hub cache, the same cache that llama.cpp
// uses for `llama-server -hf` and `llama download`, so downloads are shared.
// A downloaded file is stored directly at `snapshots/<commit>/<file>`
// instead of being symlinked to `blobs/<oid>`. llama.cpp and huggingface_hub
// both read this layout (it is their fallback when symlinks are unavailable).
// Layout reference: https://huggingface.co/docs/hub/local-cache

const REPO_ID_PATTERN = /^\w+(?:[.-]\w+)*\/\w+(?:[.-]\w+)*$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/i;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface DownloadProgress {
  percent: number;
  file: string;
  status: 'progress' | 'done';
}

export interface RepoFileEntry {
  oid: string;
  size: number;
}

/**
 * Get the Hugging Face hub cache directory, resolved with the same
 * precedence as llama.cpp
 */
export function getHfCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const candidates: Array<[string, string[]]> = [
    ['LLAMA_CACHE', []],
    ['HF_HUB_CACHE', []],
    ['HUGGINGFACE_HUB_CACHE', []],
    ['HF_HOME', ['hub']],
    ['XDG_CACHE_HOME', ['huggingface', 'hub']],
  ];
  for (const [name, subdirs] of candidates) {
    const base = env[name];
    if (base) {
      return path.join(base, ...subdirs);
    }
  }
  return path.join(os.homedir(), '.cache', 'huggingface', 'hub');
}

/**
 * Get the Hugging Face endpoint, resolved with the same precedence as
 * llama.cpp
 */
export function getHfEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const endpoint =
    env.MODEL_ENDPOINT || env.HF_ENDPOINT || 'https://huggingface.co';
  return endpoint.replace(/\/+$/, '');
}

function getRepoDir(cacheDir: string, repo: string): string {
  if (repo.length > 256 || !REPO_ID_PATTERN.test(repo)) {
    throw new Error(`Invalid model repository: ${repo}`);
  }
  return path.join(cacheDir, `models--${repo.split('/').join('--')}`);
}

function getSnapshotPath(repoDir: string, commit: string, file: string) {
  const snapshotDir = path.join(repoDir, 'snapshots', commit);
  const filePath = path.join(snapshotDir, file);
  const relative = path.relative(snapshotDir, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Invalid model file name: ${file}`);
  }
  return filePath;
}

function readMainRef(repoDir: string): string | null {
  let commit: string;
  try {
    commit = fs.readFileSync(path.join(repoDir, 'refs', 'main'), 'utf8').trim();
  } catch {
    return null;
  }
  return COMMIT_PATTERN.test(commit) ? commit : null;
}

function writeMainRef(repoDir: string, commit: string): void {
  const refPath = path.join(repoDir, 'refs', 'main');
  const tmpPath = `${refPath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(refPath), { recursive: true });
  fs.writeFileSync(tmpPath, commit);
  fs.renameSync(tmpPath, refPath);
}

function listSnapshotCommits(repoDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(repoDir, 'snapshots'), {
      withFileTypes: true,
    });
  } catch {
    return [];
  }
  return entries
    .filter(entry => entry.isDirectory() && COMMIT_PATTERN.test(entry.name))
    .map(entry => entry.name);
}

/**
 * List the files that make up a model: every part of a split GGUF model
 * (`<name>-00001-of-00002.gguf`), or just the file itself
 *
 * llama.cpp is given the first part and loads the others from beside it.
 */
export function getModelParts(file: string): string[] {
  const match = /^(.*-)\d{5}-of-(\d{5})\.gguf$/i.exec(file);
  if (!match) {
    return [file];
  }
  const [, prefix, count] = match;
  return Array.from({ length: Number(count) }, (_, i) => {
    const part = String(i + 1).padStart(5, '0');
    return `${prefix}${part}-of-${count}.gguf`;
  });
}

/**
 * Find a model file in the Hugging Face hub cache
 *
 * Looks in the snapshot that `refs/main` points to first, then in the other
 * snapshots of the repository. A split model counts as cached only when the
 * snapshot has all of its parts.
 *
 * @param repo - HuggingFace repository (e.g., "ggml-org/bge-m3-Q8_0-GGUF")
 * @param file - Model filename (e.g., "bge-m3-q8_0.gguf")
 * @returns Path to the cached model file, or null if it is not cached
 */
export function findCachedModel(
  repo: string,
  file: string,
  cacheDir: string = getHfCacheDir()
): string | null {
  const repoDir = getRepoDir(cacheDir, repo);
  const mainCommit = readMainRef(repoDir);
  const commits = listSnapshotCommits(repoDir).sort((a, b) =>
    a === mainCommit ? -1 : b === mainCommit ? 1 : 0
  );
  const parts = getModelParts(file);
  for (const commit of commits) {
    const filePath = getSnapshotPath(repoDir, commit, file);
    if (
      parts.every(part => fs.existsSync(getSnapshotPath(repoDir, commit, part)))
    ) {
      return filePath;
    }
  }
  return null;
}

/**
 * Pick the commit of the `main` branch from the `/api/models/<repo>/refs`
 * response
 */
export function parseMainCommit(refs: unknown): string {
  const branches = (refs as { branches?: unknown } | null)?.branches;
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      const { name, targetCommit } = (branch ?? {}) as {
        name?: unknown;
        targetCommit?: unknown;
      };
      if (
        name === 'main' &&
        typeof targetCommit === 'string' &&
        COMMIT_PATTERN.test(targetCommit)
      ) {
        return targetCommit;
      }
    }
  }
  throw new Error('Repository has no main branch');
}

/**
 * Find a file in the `/api/models/<repo>/tree/<commit>?recursive=true`
 * response
 */
export function parseRepoFileEntry(tree: unknown, file: string): RepoFileEntry {
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const entry = (item ?? {}) as {
        type?: unknown;
        path?: unknown;
        oid?: unknown;
        size?: unknown;
        lfs?: { oid?: unknown; size?: unknown } | null;
      };
      if (entry.type !== 'file' || entry.path !== file) {
        continue;
      }
      const oid = entry.lfs ? entry.lfs.oid : entry.oid;
      const size = entry.lfs ? entry.lfs.size : entry.size;
      if (typeof oid !== 'string' || !OID_PATTERN.test(oid)) {
        throw new Error(`Invalid object ID for ${file}`);
      }
      if (typeof size !== 'number' || !Number.isSafeInteger(size)) {
        throw new Error(`Invalid file size for ${file}`);
      }
      return { oid, size };
    }
  }
  throw new Error(`Model file not found in repository: ${file}`);
}

function curlErrorMessage(code: number | null): string {
  switch (code) {
    case 6:
      return 'Could not resolve host (check internet connection)';
    case 7:
      return 'Failed to connect to server';
    case 22:
      return 'HTTP error from Hugging Face - check repository and filename';
    case 28:
      return 'Download timed out (connection too slow or stalled)';
    default:
      return `curl failed with exit code ${code}`;
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const body = await new Promise<string>((resolve, reject) => {
    const curl = spawn('curl', [
      '-sS',
      '-L',
      '--fail',
      '--connect-timeout',
      '30',
      '-H',
      'Accept: application/json',
      url,
    ]);
    let stdout = '';
    let stderr = '';
    curl.stdout?.on('data', data => {
      stdout += data.toString();
    });
    curl.stderr?.on('data', data => {
      stderr += data.toString();
    });
    curl.on('error', error => {
      reject(new Error(`Failed to start curl: ${error.message}`));
    });
    curl.on('close', code => {
      if (code === 0) {
        resolve(stdout);
      } else {
        const detail = stderr.trim();
        reject(
          new Error(
            `Failed to fetch ${url}: ${curlErrorMessage(code)}` +
              (detail ? ` (${detail})` : '')
          )
        );
      }
    });
  });
  return JSON.parse(body);
}

function curlDownload(
  url: string,
  outputPath: string,
  file: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const curl = spawn('curl', [
      '-L', // Follow redirects
      '--fail', // Fail on HTTP errors (4xx, 5xx)
      '-C',
      '-', // Resume from the partial file if there is one
      '--connect-timeout',
      '30', // 30 seconds to establish connection
      '--speed-limit',
      '1000', // Minimum 1KB/s
      '--speed-time',
      '60', // Fail if below speed-limit for 60 seconds
      '--progress-bar',
      '-o',
      outputPath,
      url,
    ]);

    let progressBuffer = '';

    curl.stderr?.on('data', data => {
      const chunk = data.toString();
      progressBuffer += chunk;

      if (onProgress) {
        // Parse progress bar: "###...### 100.0%"
        // Each '#' represents ~1.4% progress (72 total)
        // NOTE: If curl changes its output format, parsing will fail gracefully
        // (no progress updates), but download will continue and succeed
        const hashMatches = progressBuffer.match(/#/g);
        if (hashMatches) {
          const percent = Math.min(
            Math.floor((hashMatches.length / 72) * 100),
            100
          );

          // Check for percentage in the output
          const percentMatch = chunk.match(/(\d+\.\d+)%/);
          const displayPercent = percentMatch
            ? parseFloat(percentMatch[1])
            : percent;

          onProgress({
            percent: displayPercent,
            file,
            status: 'progress',
          });
        }
      }
    });

    curl.on('error', error => {
      reject(new Error(`Failed to start download: ${error.message}`));
    });

    curl.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else if (signal) {
        reject(new Error(`Download killed with signal ${signal}`));
      } else {
        reject(new Error(curlErrorMessage(code)));
      }
    });
  });
}

function getFileSize(filePath: string): number | null {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

/**
 * Download one file of a repository to `finalPath`, unless it is there already
 *
 * The file is downloaded to `blobs/<oid>.incomplete` and moved into the
 * snapshot only after its size has been verified, so an interrupted download
 * is never mistaken for a cached model. The next attempt resumes it.
 */
async function downloadRepoFile(
  baseUrl: string,
  file: string,
  entry: RepoFileEntry,
  repoDir: string,
  finalPath: string,
  onProgress: (progress: DownloadProgress) => void
): Promise<void> {
  if (fs.existsSync(finalPath)) {
    return;
  }

  const partialPath = path.join(repoDir, 'blobs', `${entry.oid}.incomplete`);
  fs.mkdirSync(path.dirname(partialPath), { recursive: true });

  const partialSize = getFileSize(partialPath);
  if (partialSize !== null && partialSize > entry.size) {
    fs.unlinkSync(partialPath);
  }
  if (getFileSize(partialPath) !== entry.size) {
    const encodedFile = file.split('/').map(encodeURIComponent).join('/');
    await curlDownload(
      `${baseUrl}/${encodedFile}`,
      partialPath,
      file,
      onProgress
    );
  }

  const downloadedSize = getFileSize(partialPath);
  if (downloadedSize !== entry.size) {
    fs.rmSync(partialPath, { force: true });
    throw new Error(
      `Downloaded file has unexpected size: ${downloadedSize} bytes ` +
        `(expected ${entry.size} bytes)`
    );
  }

  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.renameSync(partialPath, finalPath);
}

/**
 * Download a model from HuggingFace into the Hugging Face hub cache, with all
 * of its parts when it is split
 *
 * @param repo - HuggingFace repository (e.g., "ggml-org/bge-m3-Q8_0-GGUF")
 * @param file - Model filename (e.g., "bge-m3-q8_0.gguf"), the first part of a
 *   split model
 * @param onProgress - Optional callback for progress updates
 * @returns Promise that resolves to the cached model path
 */
export async function downloadModel(
  repo: string,
  file: string,
  onProgress?: (progress: DownloadProgress) => void,
  cacheDir: string = getHfCacheDir(),
  endpoint: string = getHfEndpoint()
): Promise<string> {
  const repoDir = getRepoDir(cacheDir, repo);
  const commit = parseMainCommit(
    await fetchJson(`${endpoint}/api/models/${repo}/refs`)
  );
  const tree = await fetchJson(
    `${endpoint}/api/models/${repo}/tree/${commit}?recursive=true`
  );
  const parts = getModelParts(file).map(part => ({
    file: part,
    entry: parseRepoFileEntry(tree, part),
  }));
  const totalSize = parts.reduce((sum, part) => sum + part.entry.size, 0);

  let finishedSize = 0;
  for (const part of parts) {
    const finishedBefore = finishedSize;
    await downloadRepoFile(
      `${endpoint}/${repo}/resolve/${commit}`,
      part.file,
      part.entry,
      repoDir,
      getSnapshotPath(repoDir, commit, part.file),
      // Report the progress of the whole model, not of each part
      progress => {
        const partSize = (progress.percent / 100) * part.entry.size;
        onProgress?.({
          ...progress,
          percent: ((finishedBefore + partSize) / totalSize) * 100,
        });
      }
    );
    finishedSize += part.entry.size;
  }

  writeMainRef(repoDir, commit);
  return getSnapshotPath(repoDir, commit, file);
}
