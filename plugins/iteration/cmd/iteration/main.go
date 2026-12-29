package main

import (
	"os"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
)

func main() {
	os.Exit(app.RunStdio(app.Options{}))
}
