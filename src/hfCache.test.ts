import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  downloadModel,
  findCachedModel,
  getHfCacheDir,
  getHfEndpoint,
  getModelParts,
  parseMainCommit,
  parseRepoFileEntry,
} from './hfCache';

const REPO = 'ggml-org/bge-m3-Q8_0-GGUF';
const FILE = 'bge-m3-q8_0.gguf';
const SPLIT_PARTS = [
  'Q4/model-Q4-00001-of-00002.gguf',
  'Q4/model-Q4-00002-of-00002.gguf',
];
const COMMIT_A = '9eba04c5d75ba5a1595e45de734d36bef4e5cb98';
const COMMIT_B = '3093af03b1a635e67b084b1d8c03c5f5e020fd05';

describe('getHfCacheDir', () => {
  it('follows the same precedence as llama.cpp', () => {
    expect(
      getHfCacheDir({
        LLAMA_CACHE: '/llama',
        HF_HUB_CACHE: '/hub',
        HF_HOME: '/hf',
      })
    ).toBe('/llama');
    expect(getHfCacheDir({ HF_HUB_CACHE: '/hub', HF_HOME: '/hf' })).toBe(
      '/hub'
    );
    expect(getHfCacheDir({ HUGGINGFACE_HUB_CACHE: '/legacy-hub' })).toBe(
      '/legacy-hub'
    );
    expect(getHfCacheDir({ HF_HOME: '/hf', XDG_CACHE_HOME: '/xdg' })).toBe(
      path.join('/hf', 'hub')
    );
    expect(getHfCacheDir({ XDG_CACHE_HOME: '/xdg' })).toBe(
      path.join('/xdg', 'huggingface', 'hub')
    );
    expect(getHfCacheDir({})).toBe(
      path.join(os.homedir(), '.cache', 'huggingface', 'hub')
    );
  });
});

describe('getHfEndpoint', () => {
  it('follows the same precedence as llama.cpp', () => {
    expect(
      getHfEndpoint({ MODEL_ENDPOINT: 'http://a/', HF_ENDPOINT: 'http://b' })
    ).toBe('http://a');
    expect(getHfEndpoint({ HF_ENDPOINT: 'http://b//' })).toBe('http://b');
    expect(getHfEndpoint({})).toBe('https://huggingface.co');
  });
});

describe('getModelParts', () => {
  it('lists every part of a split model', () => {
    expect(getModelParts(SPLIT_PARTS[0])).toEqual(SPLIT_PARTS);
  });

  it('returns other files as they are', () => {
    expect(getModelParts(FILE)).toEqual([FILE]);
  });
});

describe('findCachedModel', () => {
  let cacheDir: string;
  const repoDir = () =>
    path.join(cacheDir, 'models--ggml-org--bge-m3-Q8_0-GGUF');

  const addSnapshotFile = (commit: string, file: string) => {
    const filePath = path.join(repoDir(), 'snapshots', commit, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'gguf');
    return filePath;
  };

  const setMainRef = (commit: string) => {
    fs.mkdirSync(path.join(repoDir(), 'refs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir(), 'refs', 'main'), commit);
  };

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-hf-cache-'));
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('returns null when the repository is not cached', () => {
    expect(findCachedModel(REPO, FILE, cacheDir)).toBeNull();
  });

  it('finds a file in the snapshot of refs/main', () => {
    const filePath = addSnapshotFile(COMMIT_A, FILE);
    setMainRef(COMMIT_A);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBe(filePath);
  });

  it('prefers the snapshot of refs/main over other snapshots', () => {
    addSnapshotFile(COMMIT_A, FILE);
    const mainFilePath = addSnapshotFile(COMMIT_B, FILE);
    setMainRef(COMMIT_B);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBe(mainFilePath);
  });

  it('falls back to another snapshot that has the file', () => {
    const filePath = addSnapshotFile(COMMIT_A, FILE);
    addSnapshotFile(COMMIT_B, 'other.gguf');
    setMainRef(COMMIT_B);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBe(filePath);
  });

  it('finds a split model only when all of its parts are there', () => {
    const firstPath = addSnapshotFile(COMMIT_A, SPLIT_PARTS[0]);
    setMainRef(COMMIT_A);
    expect(findCachedModel(REPO, SPLIT_PARTS[0], cacheDir)).toBeNull();
    addSnapshotFile(COMMIT_A, SPLIT_PARTS[1]);
    expect(findCachedModel(REPO, SPLIT_PARTS[0], cacheDir)).toBe(firstPath);
  });

  it('follows snapshot symlinks created by llama.cpp', () => {
    const blobPath = path.join(repoDir(), 'blobs', 'a'.repeat(64));
    fs.mkdirSync(path.dirname(blobPath), { recursive: true });
    fs.writeFileSync(blobPath, 'gguf');
    const linkPath = path.join(repoDir(), 'snapshots', COMMIT_A, FILE);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(linkPath), blobPath), linkPath);
    setMainRef(COMMIT_A);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBe(linkPath);
  });

  it('ignores a dangling snapshot symlink', () => {
    const linkPath = path.join(repoDir(), 'snapshots', COMMIT_A, FILE);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync('../../blobs/missing', linkPath);
    setMainRef(COMMIT_A);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBeNull();
  });

  it('rejects repository and file names that escape the cache', () => {
    expect(() => findCachedModel('../evil', FILE, cacheDir)).toThrow(
      'Invalid model repository'
    );
    expect(() => findCachedModel('a/b/c', FILE, cacheDir)).toThrow(
      'Invalid model repository'
    );
    addSnapshotFile(COMMIT_A, 'other.gguf');
    expect(() => findCachedModel(REPO, '../../x.gguf', cacheDir)).toThrow(
      'Invalid model file name'
    );
  });
});

describe('parseMainCommit', () => {
  it('returns the target commit of the main branch', () => {
    const refs = {
      tags: [],
      branches: [
        { name: 'dev', ref: 'refs/heads/dev', targetCommit: COMMIT_B },
        { name: 'main', ref: 'refs/heads/main', targetCommit: COMMIT_A },
      ],
      converts: [],
    };
    expect(parseMainCommit(refs)).toBe(COMMIT_A);
  });

  it('throws when there is no valid main branch', () => {
    expect(() => parseMainCommit({ branches: [] })).toThrow('no main branch');
    expect(() =>
      parseMainCommit({
        branches: [{ name: 'main', targetCommit: '../../etc' }],
      })
    ).toThrow('no main branch');
    expect(() => parseMainCommit(null)).toThrow('no main branch');
  });
});

describe('parseRepoFileEntry', () => {
  const tree = [
    {
      type: 'file',
      oid: '2ec11619361802566afde09b3da036fa740e5ad4',
      size: 516,
      path: 'README.md',
    },
    {
      type: 'file',
      oid: '150dfdb7c960d31ac40d83ba137719a0106b5b19',
      size: 634553760,
      lfs: {
        oid: 'aa473d51f451a22f0fcf39ba3330c14bed38a385712b1113440f69df4047a173',
        size: 634553760,
        pointerSize: 134,
      },
      path: FILE,
    },
    { type: 'directory', oid: 'b'.repeat(40), size: 0, path: 'assets' },
  ];

  it('uses the LFS object ID and size for LFS files', () => {
    expect(parseRepoFileEntry(tree, FILE)).toEqual({
      oid: 'aa473d51f451a22f0fcf39ba3330c14bed38a385712b1113440f69df4047a173',
      size: 634553760,
    });
  });

  it('uses the git object ID and size for other files', () => {
    expect(parseRepoFileEntry(tree, 'README.md')).toEqual({
      oid: '2ec11619361802566afde09b3da036fa740e5ad4',
      size: 516,
    });
  });

  it('throws when the file is missing or malformed', () => {
    expect(() => parseRepoFileEntry(tree, 'missing.gguf')).toThrow('not found');
    expect(() => parseRepoFileEntry(tree, 'assets')).toThrow('not found');
    expect(() =>
      parseRepoFileEntry(
        [{ type: 'file', path: FILE, oid: '../x', size: 1 }],
        FILE
      )
    ).toThrow('Invalid object ID');
  });
});

describe('downloadModel', () => {
  const content = Buffer.from(
    Array.from({ length: 64 * 1024 }, (_, i) => i % 251)
  );
  const oid = 'c'.repeat(64);
  // The parts of a split model differ in size, as the progress is weighted by it
  const splitContents = [content, content.subarray(0, 16 * 1024)];
  const splitOids = ['e'.repeat(64), 'f'.repeat(64)];
  const repoDirName = 'models--ggml-org--bge-m3-Q8_0-GGUF';

  let server: http.Server;
  let endpoint: string;
  let cacheDir: string;
  let servedSize: number;
  let resolveRequests: Array<string | undefined>;
  let splitRequests: string[];
  const splitUrls = SPLIT_PARTS.map(
    part => `/${REPO}/resolve/${COMMIT_A}/${part}`
  );

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '';
      if (url === `/api/models/${REPO}/refs`) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            tags: [],
            branches: [
              { name: 'main', ref: 'refs/heads/main', targetCommit: COMMIT_A },
            ],
            converts: [],
          })
        );
      } else if (
        url === `/api/models/${REPO}/tree/${COMMIT_A}?recursive=true`
      ) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify([
            {
              type: 'file',
              oid: 'd'.repeat(40),
              size: content.length,
              lfs: { oid, size: content.length, pointerSize: 134 },
              path: FILE,
            },
            ...SPLIT_PARTS.map((part, i) => ({
              type: 'file',
              oid: 'd'.repeat(40),
              size: splitContents[i].length,
              lfs: { oid: splitOids[i], size: splitContents[i].length },
              path: part,
            })),
          ])
        );
      } else if (splitUrls.includes(url)) {
        splitRequests.push(url);
        res.end(splitContents[splitUrls.indexOf(url)]);
      } else if (url === `/${REPO}/resolve/${COMMIT_A}/${FILE}`) {
        resolveRequests.push(req.headers.range);
        const body = content.subarray(0, servedSize);
        const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
        if (range) {
          const start = Number(range[1]);
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}`,
          });
          res.end(body.subarray(start));
        } else {
          res.end(body);
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-hf-download-'));
    servedSize = content.length;
    resolveRequests = [];
    splitRequests = [];
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  const partialPath = () =>
    path.join(cacheDir, repoDirName, 'blobs', `${oid}.incomplete`);

  it('stores the file in the snapshot and records refs/main', async () => {
    const filePath = await downloadModel(
      REPO,
      FILE,
      undefined,
      cacheDir,
      endpoint
    );
    expect(filePath).toBe(
      path.join(cacheDir, repoDirName, 'snapshots', COMMIT_A, FILE)
    );
    expect(fs.readFileSync(filePath).equals(content)).toBe(true);
    expect(
      fs.readFileSync(path.join(cacheDir, repoDirName, 'refs', 'main'), 'utf8')
    ).toBe(COMMIT_A);
    expect(fs.existsSync(partialPath())).toBe(false);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBe(filePath);
  });

  it('resumes an interrupted download', async () => {
    fs.mkdirSync(path.dirname(partialPath()), { recursive: true });
    fs.writeFileSync(partialPath(), content.subarray(0, 1000));
    const filePath = await downloadModel(
      REPO,
      FILE,
      undefined,
      cacheDir,
      endpoint
    );
    expect(resolveRequests).toEqual(['bytes=1000-']);
    expect(fs.readFileSync(filePath).equals(content)).toBe(true);
  });

  it('does not download again when the partial file is complete', async () => {
    fs.mkdirSync(path.dirname(partialPath()), { recursive: true });
    fs.writeFileSync(partialPath(), content);
    const filePath = await downloadModel(
      REPO,
      FILE,
      undefined,
      cacheDir,
      endpoint
    );
    expect(resolveRequests).toEqual([]);
    expect(fs.readFileSync(filePath).equals(content)).toBe(true);
  });

  it('discards a download of the wrong size', async () => {
    servedSize = 1000;
    await expect(
      downloadModel(REPO, FILE, undefined, cacheDir, endpoint)
    ).rejects.toThrow('unexpected size');
    expect(fs.existsSync(partialPath())).toBe(false);
    expect(findCachedModel(REPO, FILE, cacheDir)).toBeNull();
  });

  it('downloads every part of a split model', async () => {
    const percents: number[] = [];
    const filePath = await downloadModel(
      REPO,
      SPLIT_PARTS[0],
      progress => percents.push(progress.percent),
      cacheDir,
      endpoint
    );
    const snapshotDir = path.join(cacheDir, repoDirName, 'snapshots', COMMIT_A);
    expect(filePath).toBe(path.join(snapshotDir, SPLIT_PARTS[0]));
    SPLIT_PARTS.forEach((part, i) => {
      const downloaded = fs.readFileSync(path.join(snapshotDir, part));
      expect(downloaded.equals(splitContents[i])).toBe(true);
    });
    expect(findCachedModel(REPO, SPLIT_PARTS[0], cacheDir)).toBe(filePath);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents[percents.length - 1]).toBeCloseTo(100);
  });

  it('downloads only the missing part of a split model', async () => {
    const snapshotDir = path.join(cacheDir, repoDirName, 'snapshots', COMMIT_A);
    fs.mkdirSync(path.join(snapshotDir, 'Q4'), { recursive: true });
    fs.writeFileSync(path.join(snapshotDir, SPLIT_PARTS[0]), splitContents[0]);
    await downloadModel(REPO, SPLIT_PARTS[0], undefined, cacheDir, endpoint);
    expect(splitRequests).toEqual([splitUrls[1]]);
  });

  it('reports a file missing from the repository', async () => {
    await expect(
      downloadModel(REPO, 'missing.gguf', undefined, cacheDir, endpoint)
    ).rejects.toThrow('not found');
  });
});
