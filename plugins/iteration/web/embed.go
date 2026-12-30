package webassets

import (
	"embed"
	"io/fs"
)

//go:embed dist
var embeddedViews embed.FS

// FS returns the embedded view assets rooted at dist/: app/index.{html,js,css} and the chunks beside them, one bundle for both views.
func FS() (fs.FS, error) {
	return fs.Sub(embeddedViews, "dist")
}
