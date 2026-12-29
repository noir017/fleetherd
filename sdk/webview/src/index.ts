export { connect, DEFAULT_CONNECT_TIMEOUT_MS } from './client.js';
export { WebviewBridgeError, type WebviewBridgeErrorCode, type WebviewBridgeErrorOptions } from './errors.js';
export { applyLocaleToRoot, applyThemeToRoot, normalizeTheme } from './theme.js';
export type {
  ConnectOptions,
  DefaultWebviewEventMap,
  DefaultWebviewMethodMap,
  DocumentLike,
  MessagePortLike,
  ResolvedTheme,
  RootElementLike,
  Unsubscribe,
  WebviewCallArgs,
  WebviewCallOptions,
  WebviewClient,
  WebviewContext,
  WebviewEventMap,
  WebviewMethodMap,
  WebviewMethodSpec,
  WebviewTheme,
  WindowLike,
} from './types.js';
