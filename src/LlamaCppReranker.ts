import type { ChildProcess } from 'child_process';
import type { ConfigManager } from './ConfigManager';
import { WithLogging } from './WithLogging';
import { downloadModel, findCachedModel } from './hfCache';
import {
  findAvailablePort,
  killServerProcess,
  startLlamaServer,
  waitForServerReady,
  llamaServerTokenize,
  llamaServerGetContextSize,
} from './llamaCppUtils';
import type { ModelStatus } from './SonarState';

export interface RerankResult {
  index: number;
  relevanceScore: number;
}

/**
 * Cross-encoder reranking using llama.cpp server
 * Manages a separate llama.cpp server process for reranking
 */
export class LlamaCppReranker extends WithLogging {
  protected readonly componentName = 'LlamaCppReranker';

  private serverProcess: ChildProcess | null = null;
  private modelPath: string | null = null;
  private port: number | null = null;
  private exitHandlerBound: (() => void) | null = null;
  private _status: ModelStatus = 'uninitialized';
  private _contextSize: number | null = null;

  constructor(
    private serverPath: string,
    private modelRepo: string,
    private modelFile: string,
    protected configManager: ConfigManager,
    private onStatusChange: (status: ModelStatus) => void,
    private showNotice?: (msg: string, duration?: number) => void,
    private confirmDownload?: (modelId: string) => Promise<boolean>
  ) {
    super();
  }

  get status(): ModelStatus {
    return this._status;
  }

  get contextSize(): number | null {
    return this._contextSize;
  }

  async countTokens(text: string): Promise<number> {
    if (this._status !== 'ready' || !this.port) {
      throw new Error('Reranker not initialized. Call initialize() first.');
    }
    const tokens = await llamaServerTokenize(this.serverUrl, text);
    return tokens.length;
  }

  private setStatus(status: ModelStatus): void {
    this._status = status;
    this.onStatusChange(status);
  }

  async initialize(): Promise<void> {
    this.setStatus('initializing');
    try {
      this.log(`Initializing with model: ${this.modelRepo}/${this.modelFile}`);

      let modelPath = findCachedModel(this.modelRepo, this.modelFile);
      if (!modelPath) {
        const modelId = `${this.modelRepo}/${this.modelFile}`;

        // Ask for confirmation before downloading
        if (this.confirmDownload) {
          const confirmed = await this.confirmDownload(modelId);
          if (!confirmed) {
            throw new Error(
              `Download cancelled by user. ` +
                `To use a different model, change the settings and reinitialize.`
            );
          }
        }

        this.log(`Model not found in cache, downloading...`);
        modelPath = await downloadModel(
          this.modelRepo,
          this.modelFile,
          progress => {
            if (progress.status === 'progress') {
              const percent = progress.percent.toFixed(0);
              this.log(`Downloading: ${percent}%`);
            }
          }
        );
        this.log(`Downloaded model to ${modelPath}`);
      } else {
        this.log(`Using cached model: ${modelPath}`);
      }
      this.modelPath = modelPath;

      this.port = await findAvailablePort();
      this.log(`Selected port: ${this.port}`);

      await this.startServer();
      await this.waitForReady();
      this._contextSize = await llamaServerGetContextSize(this.serverUrl);
      if (this._contextSize !== null) {
        this.log(`Detected context size: ${this._contextSize}`);
      } else {
        this.warn('Failed to detect context size from /props');
      }
      this.log(`Initialized on port ${this.port}`);
    } catch (error) {
      this.setStatus('failed');
      throw error;
    }
  }

  private get serverUrl(): string {
    if (!this.port) {
      throw new Error('Server port not initialized');
    }
    return `http://localhost:${this.port}`;
  }

  private async startServer(): Promise<void> {
    if (!this.port) {
      throw new Error('Port not selected');
    }
    if (!this.modelPath) {
      throw new Error('Model path not resolved');
    }

    this.log(`Starting llama.cpp reranker server (port: ${this.port})...`);

    const args = [
      '--model',
      this.modelPath,
      '--port',
      this.port.toString(),
      '--reranking',
      '--pooling',
      'rank',
      // --parallel 1: Process one request at a time (matches SearchManager queue)
      // -kvu: Disable auto n_parallel=4 detection, use explicit --parallel value
      '--parallel',
      '1',
      '-kvu',
      '--ubatch-size',
      '8192',
      '--batch-size',
      '8192',
      '-lv',
      '0',
    ];

    const result = await startLlamaServer({
      serverPath: this.serverPath,
      args,
      logger: this.configManager.getLogger(),
      showNotice: this.showNotice,
      onExit: () => {
        this.setStatus('failed');
      },
      serverType: 'llama.cpp reranker server',
    });

    this.serverProcess = result.process;
    this.exitHandlerBound = result.exitHandler;
  }

  private async waitForReady(): Promise<void> {
    await waitForServerReady(this.serverUrl, this.configManager.getLogger());
    this.setStatus('ready');
  }

  /**
   * Rerank documents against a query
   * @param query The query string
   * @param documents Array of document strings to rerank
   * @param topN Number of top results to return (optional, returns all if not specified)
   * @returns Array of RerankResult sorted by relevance score (descending)
   */
  async rerank(
    query: string,
    documents: string[],
    topN?: number
  ): Promise<RerankResult[]> {
    if (this._status !== 'ready' || !this.port) {
      throw new Error('Reranker not initialized. Call initialize() first.');
    }

    const response = await fetch(`${this.serverUrl}/v1/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        documents,
        top_n: topN ?? documents.length,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Rerank request failed: ${response.status} ${response.statusText}. Body: ${errorText}`
      );
    }

    const data = (await response.json()) as {
      results: Array<{ index: number; relevance_score: number }>;
    };

    if (!data.results || !Array.isArray(data.results)) {
      throw new Error('Invalid rerank response from llama.cpp API');
    }

    return data.results.map(r => ({
      index: r.index,
      relevanceScore: r.relevance_score,
    }));
  }

  isReady(): boolean {
    return this._status === 'ready';
  }

  async cleanup(): Promise<void> {
    this.log(`Cleaning up...`);

    if (this.exitHandlerBound) {
      process.off('exit', this.exitHandlerBound);
      process.off('SIGINT', this.exitHandlerBound);
      process.off('SIGTERM', this.exitHandlerBound);
      this.exitHandlerBound = null;
    }

    if (this.serverProcess) {
      this.log(`Stopping server on port ${this.port}`);
      await killServerProcess(this.serverProcess, this.configManager.logger);
      this.serverProcess = null;
    }

    this.port = null;
    this.setStatus('uninitialized');

    this.log(`Completed cleanup`);
  }
}
