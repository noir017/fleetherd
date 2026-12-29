export interface BuildWebviewOptions {
  readonly entry: string;
  readonly outDir: string;
  readonly html: string;
  readonly css?: string;
  readonly minify?: boolean;
  readonly define?: Readonly<Record<string, string>>;
}

export interface BuildWebviewResult {
  readonly outDir: string;
  readonly htmlBytes: number;
  readonly jsBytes: number;
  readonly cssBytes: number;
}

export function assertSafeWebviewAssets(jsText: string, cssText: string): void;
export function buildWebview(options: BuildWebviewOptions): Promise<BuildWebviewResult>;
