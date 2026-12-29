package webassets

import (
	"embed"
	"io/fs"
)

//go:embed dist
var embeddedViews embed.FS

// FS returns the embedded view assets rooted at dist/ (<viewId>/index.{html,js,css}).
func FS() (fs.FS, error) {
	return fs.Sub(embeddedViews, "dist")
}
