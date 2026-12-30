package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"

	sdk "github.com/noir017/fleetherd/sdk/go"

	webassets "github.com/noir017/fleetherd/plugins/iteration/web"
)

// viewAssets serves the one page bundle for both views.
func viewAssets() (sdk.Handler, error) {
	assets, err := webassets.FS()
	if err != nil {
		return nil, err
	}
	if _, err := fs.Stat(assets, "app/index.js"); err != nil {
		return nil, fmt.Errorf("the page is not built (run node plugins/iteration/build.mjs): %w", err)
	}
	opt := sdk.ViewAssetOptions{Dirs: map[string]string{ViewPage: "app", ViewSide: "app"}}
	return func(_ context.Context, raw json.RawMessage) (any, error) {
		var req sdk.ViewAssetRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid views.asset params", nil)
		}
		return sdk.ReadViewAsset(assets, req, opt)
	}, nil
}
