package gatewayplugin

// CliArgSpec declares a positional argument for a plugin CLI subcommand in contributes.cli.
type CliArgSpec struct {
	Name        string `json:"name"`
	Param       string `json:"param,omitempty"`
	Type        string `json:"type,omitempty"`
	Required    *bool  `json:"required,omitempty"`
	Description string `json:"description,omitempty"`
	Enum        []any  `json:"enum,omitempty"`
}

// CliOptionSpec declares a flag option for a plugin CLI subcommand in contributes.cli.
type CliOptionSpec struct {
	Name        string `json:"name"`
	Short       string `json:"short,omitempty"`
	Param       string `json:"param,omitempty"`
	Type        string `json:"type,omitempty"`
	Required    bool   `json:"required,omitempty"`
	Description string `json:"description,omitempty"`
	Enum        []any  `json:"enum,omitempty"`
}

// CliSubcommandSpec maps one CLI subcommand to a declared session action.
type CliSubcommandSpec struct {
	Name        string          `json:"name"`
	Action      string          `json:"action"`
	Description string          `json:"description,omitempty"`
	Args        []CliArgSpec    `json:"args,omitempty"`
	Options     []CliOptionSpec `json:"options,omitempty"`
}

// CliContribution declares a plugin's standalone CLI command in manifest contributes.cli.
type CliContribution struct {
	Name        string              `json:"name"`
	Description string              `json:"description,omitempty"`
	Subcommands []CliSubcommandSpec `json:"subcommands"`
}
