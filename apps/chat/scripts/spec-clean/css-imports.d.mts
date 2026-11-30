/** The swapped CSS files a build reaches: css-imports.mjs. */
export function cssImports(swapped: ReadonlyMap<string, string>, read?: (path: string) => string): {
  rewrite(code: string, file: string): string;
  loaded(file: string): void;
  unread(): string[];
};
