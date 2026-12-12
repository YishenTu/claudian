/** Built by `scripts/compressedStaticAssets.js` (and its Vitest counterpart) from bundled library files. */
declare module 'claudian:widget-libraries' {
  /** The names the build embeds, which a widget may declare with `libs="…"`. */
  export const widgetLibraryNames: readonly string[];
  /** The library's source as a widget frame runs it; throws for a name the build does not embed. */
  export function loadWidgetLibrary(name: string): string;
}
