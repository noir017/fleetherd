package app

import (
	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func init() {
	registerModule("d2a_settings_usage", registerD2aModules)
}

func registerD2aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityAgentsHealth,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilityTriggersManage,
	)
	r.RegisterViewMethod("ui.d2a.schedule.preview", a.handleViewD2aSchedulePreview)
	r.RegisterViewMethod("ui.d2a.settings.get", a.handleViewD2aSettingsGet)
	r.RegisterViewMethod("ui.d2a.settings.preview", a.handleViewD2aSettingsPreview)
	r.RegisterViewMethod("ui.d2a.settings.save", a.handleViewD2aSettingsSave)
	r.RegisterViewMethod("ui.d2a.usage.get", a.handleViewD2aUsageGet)
}
