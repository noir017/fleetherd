package webassets

import (
	"embed"
	"io/fs"
)

//go:embed dist
var embedded embed.FS

// FS is dist/: app/index.{html,js,css}, one bundle for both views.
func FS() (fs.FS, error) { return fs.Sub(embedded, "dist") }
