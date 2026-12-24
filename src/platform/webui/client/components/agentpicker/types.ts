/** src/types.ts AgentCatalogEntry. */
export interface LaunchAgent {
  readonly id: string;
  readonly harness: string;
  readonly kind: string;
  readonly model?: string;
}

/** The agents of one machine: src/types.ts AgentCatalogGroup. */
export interface LaunchGroup {
  readonly name: string;
  readonly agents: readonly LaunchAgent[];
}

export interface OfflineMachine {
  readonly name: string;
  readonly since: number;
}
