/**
 * The page as the Mac app installed on 11-22 shows it, for a spec (`page.addInitScript(INSTALLED_MAC_APP)`) and for a sweep walk.
 *
 * OPENER_CLICK_SCRIPT is the click script of tauri-plugin-opener 2.7.2 (its src/init-iife.js), the version in
 * apps/desktop/src-tauri/Cargo.lock. An app built with `tauri_plugin_opener::init()` runs it in every page: it cancels a click on a link
 * with target="_blank" and calls the plugin's open_url command.
 *
 * INSTALLED_MAC_APP adds Tauri's global, that click script, and an `invoke` that refuses the opener's commands, as Tauri refuses a plugin
 * command that no capability allows (apps/desktop/src-tauri/capabilities/main.json lists none of the opener's). `window.openerCalls`
 * counts the refused calls. Any other command answers null.
 */
export const OPENER_CLICK_SCRIPT = String.raw`!function(){"use strict";"function"==typeof SuppressedError&&SuppressedError,window.addEventListener("click",function(e){if(e.defaultPrevented||0!==e.button||e.metaKey||e.altKey)return;const t=e.composedPath().find(e=>e instanceof Node&&"A"===e.nodeName.toUpperCase());if(!t||!t.href||"_blank"!==t.target&&!e.ctrlKey&&!e.shiftKey)return;const n=new URL(t.href);["http:","https:","mailto:","tel:"].every(e=>n.protocol!==e)||(e.preventDefault(),async function(e,t={},n){window.__TAURI_INTERNALS__.invoke(e,t,n)}("plugin:opener|open_url",{url:n}))})}();`;

export const INSTALLED_MAC_APP = `
  window.openerCalls = 0;
  Object.assign(window, { __TAURI_INTERNALS__: {
    invoke: (cmd) => {
      if (!String(cmd).startsWith("plugin:opener|")) return Promise.resolve(null);
      window.openerCalls += 1;
      return Promise.reject("opener.open_url not allowed. Permissions associated with this command: opener:allow-open-url, opener:default");
    },
    transformCallback: () => 0,
    metadata: {},
  } });
  ${OPENER_CLICK_SCRIPT}
`;
