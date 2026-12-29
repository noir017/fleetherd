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
	// MethodViewsCall is the gateway-to-plugin request method forwarded from a view iframe.
	MethodViewsCall = "views.call"
	// MethodUIEmit is the plugin-to-gateway request method to push events to open views.
	MethodUIEmit = "ui.emit"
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
	Actor    string `json:"actor,omitempty"`
	PluginID string `json:"pluginId,omitempty"`
	Topic    string `json:"topic,omitempty"`
	View     string `json:"view"`
	// ApprovalToken is a gateway-minted single-use token scoped to an in-flight human views.call.
	ApprovalToken string `json:"approvalToken,omitempty"`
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

// ViewCallRequest is the payload sent by the gateway for views.call.
type ViewCallRequest struct {
	Instance string          `json:"instance"`
	View     string          `json:"view"`
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params,omitempty"`
	Context  ViewContext     `json:"context"`
}

// ViewCallHandler handles a views.call request from an open view instance.
type ViewCallHandler func(ctx context.Context, req ViewCallRequest) (any, error)

// UIEmitParams is the payload sent by a plugin for ui.emit.
type UIEmitParams struct {
	Instance string `json:"instance,omitempty"`
	View     string `json:"view,omitempty"`
	Event    string `json:"event"`
	Data     any    `json:"data,omitempty"`
}

// UIEmitResult is the response returned by the gateway for ui.emit.
type UIEmitResult struct {
	Delivered int `json:"delivered"`
}

// HandleViewCall registers a views.call handler receiving parsed ViewCallRequest (including gateway-minted Context).
func (p *Plugin) HandleViewCall(handler ViewCallHandler) error {
	if handler == nil {
		return errors.New("gatewayplugin: view call handler must not be nil")
	}
	return p.Handle(MethodViewsCall, func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req ViewCallRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, NewRPCError(ErrCodeInvalidParams, "invalid views.call params", nil)
		}
		if req.Instance == "" || req.View == "" || req.Method == "" {
			return nil, NewRPCError(ErrCodeInvalidParams, "views.call requires instance, view, and method", nil)
		}
		return handler(ctx, req)
	})
}

// EmitUI sends a ui.emit request to push an event to one view instance or all open instances of a view.
func (p *Plugin) EmitUI(ctx context.Context, params UIEmitParams) (UIEmitResult, error) {
	if params.Instance == "" && params.View == "" {
		return UIEmitResult{}, errors.New("gatewayplugin: ui.emit requires instance or view")
	}
	if params.Event == "" {
		return UIEmitResult{}, errors.New("gatewayplugin: ui.emit requires event")
	}
	raw, err := p.Call(ctx, MethodUIEmit, params)
	if err != nil {
		return UIEmitResult{}, err
	}
	var out UIEmitResult
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			return UIEmitResult{}, err
		}
	}
	return out, nil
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
