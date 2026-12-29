package app

func init() {
	registerModule("r3", registerR3Modules)
}

func registerR3Modules(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.grants.reauthorize", a.handleUIIterationGrantsReauthorize)
}
