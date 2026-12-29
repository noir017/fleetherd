package app

func init() {
	registerModule("r7", registerR7Modules)
}

func registerR7Modules(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.tasks.add.parse", a.handleViewTasksAddParse)
	r.RegisterViewMethod("ui.iteration.tasks.add", a.handleViewTasksAdd)
}
