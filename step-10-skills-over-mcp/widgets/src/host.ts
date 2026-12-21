// Shared host-theming helpers for the server's widgets.
//
// Every widget starts from its own light/dark fallback tokens, then adopts the
// host's theme, style variables, fonts and safe-area insets through the
// standard MCP Apps APIs. Nothing here is specific to Claude or ChatGPT.
import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

export function applyHostContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) {
    applyHostStyleVariables(context.styles.variables);
  }
  if (context.styles?.css?.fonts) {
    applyHostFonts(context.styles.css.fonts);
  }
  // host-context-changed notifications can be partial, so only update the
  // safe-area insets when the host actually sent them.
  const insets = context.safeAreaInsets;
  if (insets) {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--safe-top", `${insets.top}px`);
    rootStyle.setProperty("--safe-right", `${insets.right}px`);
    rootStyle.setProperty("--safe-bottom", `${insets.bottom}px`);
    rootStyle.setProperty("--safe-left", `${insets.left}px`);
  }
}
