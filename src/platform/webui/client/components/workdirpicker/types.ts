/** A folder as the picker lists it: src/types.ts WorkdirScreen, as much of it as the page reads. */
export interface WorkdirScreen {
  readonly agentId: string;
  readonly host?: string;
  readonly root?: string;
  readonly current?: string;
  readonly browsing: string;
  readonly breadcrumbs?: readonly WorkdirCrumb[];
  readonly parent?: { readonly path: string; readonly buttonId: string } | null;
  readonly home?: { readonly path: string; readonly buttonId: string } | null;
  readonly refreshId?: string;
  readonly selectCurrent: WorkdirCurrent;
  readonly entries?: readonly WorkdirEntry[];
  readonly error?: string;
  readonly truncated: number;
  readonly order?: 'frecency';
}

export interface WorkdirCrumb {
  readonly name: string;
  readonly path: string;
  readonly buttonId: string;
}

export interface WorkdirEntry {
  readonly name: string;
  readonly path: string;
  readonly enterId: string;
  readonly pickId: string;
  readonly current?: boolean;
  readonly root?: boolean;
}

export interface WorkdirCurrent {
  readonly path: string;
  readonly buttonId: string;
  readonly current?: boolean;
  readonly root?: boolean;
}
