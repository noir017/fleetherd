export interface BuildWebviewOptions {
  readonly entry: string;
  readonly outDir: string;
  readonly html?: string;
  readonly css?: string;
  /** The plugin's id: rules for the whole document or every element are confined to its views. */
  readonly plugin?: string;
  readonly minify?: boolean;
  readonly define?: Readonly<Record<string, string>>;
}

export interface BuildWebviewResult {
  readonly outDir: string;
  readonly htmlBytes: number;
  readonly jsBytes: number;
  readonly cssBytes: number;
  readonly chunks: readonly { readonly name: string; readonly bytes: number }[];
}

export function buildWebview(options: BuildWebviewOptions): Promise<BuildWebviewResult>;
export function confineGlobalSelectors(css: string, scope: string): string;
export function viewScope(pluginId: string): string;
