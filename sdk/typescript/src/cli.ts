/** Scalar types accepted by a plugin CLI positional argument. */
export type CliArgType = 'string' | 'number' | 'integer' | 'boolean' | 'json';

/** Value types accepted by a plugin CLI option flag. */
export type CliOptionType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'string[]'
  | 'number[]'
  | 'integer[]'
  | 'json';

/** Positional argument specification inside `contributes.cli.subcommands[].args`. */
export interface CliArgSpec {
  readonly name: string;
  readonly param?: string;
  readonly type?: CliArgType;
  readonly required?: boolean;
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
}

/** Option flag specification inside `contributes.cli.subcommands[].options`. */
export interface CliOptionSpec {
  readonly name: string;
  readonly short?: string;
  readonly param?: string;
  readonly type?: CliOptionType;
  readonly required?: boolean;
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
}

/** Subcommand specification inside `contributes.cli.subcommands`. */
export interface CliSubcommandSpec {
  readonly name: string;
  readonly action: string;
  readonly description?: string;
  readonly args?: readonly CliArgSpec[];
  readonly options?: readonly CliOptionSpec[];
}

/** Standalone CLI command declaration inside manifest `contributes.cli`. */
export interface CliContribution {
  readonly name: string;
  readonly description?: string;
  readonly subcommands: readonly CliSubcommandSpec[];
}
