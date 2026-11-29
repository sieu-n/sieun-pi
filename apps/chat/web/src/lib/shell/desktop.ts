/** True inside apps/desktop, the Mac app, because Tauri adds `__TAURI_INTERNALS__` to every page it shows. */
export const inDesktopShell = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Marks the root, so CSS outside TopBar, such as Dialog's room for the window buttons, can follow the Mac app. */
if (inDesktopShell) document.documentElement.dataset.shell = "desktop";

/**
 * In the Mac app, opens a click on a link with target="_blank" (or a Ctrl or Shift click on any link) through `window.open`, which the app
 * answers by opening the link in the default browser (apps/desktop/src-tauri/src/main.rs `on_new_window`).
 * An app built with `tauri_plugin_opener::init()`, as the one installed on 11-22 was, runs that plugin's click script on `window`: it
 * cancels each such click and calls the plugin's `open_url` command, which the app's capability does not allow, so the click did nothing,
 * as with Add account's "Open sign-in page" (owner, #sw-factory-build p273, 11-30). That script leaves a cancelled click alone.
 * main.ts calls this after the mount, so the listener runs after every handler of the page, Svelte's own on `document` for a dialog moved
 * to the body included, and leaves a link whose handler took the click alone; `document` hears a click before `window` does.
 */
export function openLinksOutside(): void {
  if (!inDesktopShell) return;
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey) return;
    const link = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
    if (!link || !(link.target === "_blank" || event.ctrlKey || event.shiftKey) || !/^(https?|mailto):/.test(link.href)) return;
    event.preventDefault();
    window.open(link.href, "_blank", "noopener");
  });
}
