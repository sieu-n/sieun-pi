// A swapped CSS file that another CSS file brings in with @import. vite inlines an @import itself: it reads the imported file from disk,
// outside the plugin hooks that swap a file (vite.mjs `load`), so a build with web/src/lib/ui/prose.css in the overlay held the release's
// prose.css and said nothing (11-30, a spec "failed with its fix" on a build that had 0 lines of it). The importer goes through
// `transform`, so its @import of a swapped file is pointed at the overlay's source there, and a swapped CSS file no build step read
// fails the build by name.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const IMPORT = /(@import\s+(?:url\(\s*)?["'])(\.{1,2}\/[^"']+)(["'])/g;
/** A relative @import or url() in a source that vite reads from where the source lies, which would resolve beside it, in the checkout. */
const RELATIVE = /@import\s+(?:url\(\s*)?["']\.{1,2}\/|url\(\s*["']?\.{1,2}\//;

/**
 * `swapped` maps a release file's path to its overlay source. `rewrite` answers a CSS file's code with each @import of a swapped file
 * pointed at that file's source, `loaded` notes a swapped file the load hook served, and `unread` lists the swapped CSS files neither reached.
 */
export function cssImports(swapped, read = path => readFileSync(path, "utf8")) {
  const reached = new Set();
  return {
    rewrite(code, file) {
      return code.replace(IMPORT, (all, head, spec, tail) => {
        const target = resolve(dirname(file), spec);
        const source = swapped.get(target);
        if (!source) return all;
        if (RELATIVE.test(read(source))) {
          throw new Error(`spec-clean cannot swap ${target}: ${file} brings it in with @import, and its source ${source} has a relative @import or url(), which would read the file beside the source`);
        }
        reached.add(target);
        return `${head}${source}${tail}`;
      });
    },
    loaded(file) {
      reached.add(file);
    },
    unread() {
      return [...swapped.keys()].filter(path => path.endsWith(".css") && !reached.has(path));
    },
  };
}
