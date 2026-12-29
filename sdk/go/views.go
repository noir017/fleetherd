package gatewayplugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"regexp"
	"unicode/utf8"
)

const (
	// CapabilityUIViews is the capability required for isolated plugin views.
	CapabilityUIViews = "ui.views"
	// MethodViewsAsset is the gateway-to-plugin request method for loading view assets in chunks.
	MethodViewsAsset = "views.asset"
	// MethodViewsOpen is the gateway-to-plugin request method sent when a view instance opens.
	MethodViewsOpen = "views.open"
	// MethodViewsClose is the gateway-to-plugin notification sent when a view instance closes.
	MethodViewsClose = "views.close"
	// ViewAssetChunkBytes is the maximum UTF-8 byte length of one views.asset chunk (256 KiB).
	ViewAssetChunkBytes = 256 * 1024
)

// ViewPart names one asset part of a declared view.
type ViewPart string

const (
	ViewPartHTML ViewPart = "html"
	ViewPartJS   ViewPart = "js"
	ViewPartCSS  ViewPart = "css"
)

var viewIDRegexp = regexp.MustCompile(`^[a-z][a-z0-9-]{0,40}$`)

// ViewAssetRequest is the payload sent by the gateway for views.asset.
type ViewAssetRequest struct {
	View   string   `json:"view"`
	Part   ViewPart `json:"part"`
	Offset int      `json:"offset"`
}

// ViewAssetResponse is the payload returned by a plugin for views.asset.
type ViewAssetResponse struct {
	Text string `json:"text"`
	Next *int   `json:"next,omitempty"`
}

// ViewContext carries gateway-minted identity and placement metadata for a view instance.
type ViewContext struct {
	Operator string `json:"operator"`
	Topic    string `json:"topic,omitempty"`
	View     string `json:"view"`
}

// ViewOpenRequest is the payload sent by the gateway for views.open.
type ViewOpenRequest struct {
	Instance string          `json:"instance"`
	View     string          `json:"view"`
	Params   json.RawMessage `json:"params,omitempty"`
	Context  ViewContext     `json:"context"`
}

// ViewCloseRequest is the payload sent by the gateway for views.close.
type ViewCloseRequest struct {
	Instance string `json:"instance"`
	View     string `json:"view"`
	Reason   string `json:"reason"`
}

// ViewAssetOptions configures ServeViewsFS / ServeViewsDir.
type ViewAssetOptions struct {
	// ChunkBytes overrides the chunk size (clamped to 1..ViewAssetChunkBytes).
	ChunkBytes int
}

// ServeViewsDir registers a views.asset handler serving <viewId>/index.{html,js,css} from dir.
func (p *Plugin) ServeViewsDir(dir string, opts ...ViewAssetOptions) error {
	return p.ServeViewsFS(os.DirFS(dir), opts...)
}

// ServeViewsFS registers a views.asset handler serving <viewId>/index.{html,js,css} from fsys (for example embed.FS).
func (p *Plugin) ServeViewsFS(fsys fs.FS, opts ...ViewAssetOptions) error {
	if fsys == nil {
		return errors.New("gatewayplugin: views fs must not be nil")
	}
	chunkSize := ViewAssetChunkBytes
	if len(opts) > 0 && opts[0].ChunkBytes > 0 && opts[0].ChunkBytes < chunkSize {
		chunkSize = opts[0].ChunkBytes
	}
	return p.Handle(MethodViewsAsset, func(_ context.Context, raw json.RawMessage) (any, error) {
		var req ViewAssetRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, NewRPCError(ErrCodeInvalidParams, "invalid views.asset params", nil)
		}
		return readViewAssetChunk(fsys, req, chunkSize)
	})
}

func readViewAssetChunk(fsys fs.FS, req ViewAssetRequest, chunkSize int) (ViewAssetResponse, error) {
	if !viewIDRegexp.MatchString(req.View) {
		return ViewAssetResponse{}, NewRPCError(ErrCodeInvalidParams, fmt.Sprintf("invalid view id %q", req.View), nil)
	}
	if req.Offset < 0 {
		return ViewAssetResponse{}, NewRPCError(ErrCodeInvalidParams, "offset must be >= 0", nil)
	}
	fileName, ok := viewPartFileName(req.Part)
	if !ok {
		return ViewAssetResponse{}, NewRPCError(ErrCodeInvalidParams, fmt.Sprintf("invalid view part %q", req.Part), nil)
	}

	assetPath := path.Join(req.View, fileName)
	data, err := fs.ReadFile(fsys, assetPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && req.Part != ViewPartHTML {
			return ViewAssetResponse{Text: ""}, nil
		}
		if errors.Is(err, fs.ErrNotExist) {
			return ViewAssetResponse{}, NewRPCError(ErrCodeInvalidParams, fmt.Sprintf("view %q asset %s not found", req.View, fileName), nil)
		}
		return ViewAssetResponse{}, NewRPCError(ErrCodeInternalError, fmt.Sprintf("failed to read %s: %v", assetPath, err), nil)
	}

	return sliceUTF8Chunk(data, req.Offset, chunkSize), nil
}

func viewPartFileName(part ViewPart) (string, bool) {
	switch part {
	case ViewPartHTML:
		return "index.html", true
	case ViewPartJS:
		return "index.js", true
	case ViewPartCSS:
		return "index.css", true
	default:
		return "", false
	}
}

func sliceUTF8Chunk(data []byte, offset, chunkSize int) ViewAssetResponse {
	if offset >= len(data) {
		return ViewAssetResponse{Text: ""}
	}
	end := offset + chunkSize
	if end >= len(data) {
		return ViewAssetResponse{Text: string(data[offset:])}
	}
	for end > offset && !utf8.RuneStart(data[end]) {
		end--
	}
	if end == offset {
		_, size := utf8.DecodeRune(data[offset:])
		if size <= 0 {
			size = 1
		}
		end = offset + size
	}
	next := end
	return ViewAssetResponse{
		Text: string(data[offset:end]),
		Next: &next,
	}
}
