/**
 * Which page a request shows, read from the route it matched. Only the server reads it (`+layout.server.ts`) and hands it to the
 * browser as `openPath` in the layout's data, because the browser may hold another address for the same view: apps/chat serves the
 * page view at /wiki/<path>, with no /page/ in it (apps/chat/server/wiki/routes.ts), and SvelteKit's client matches its route from the
 * address. While the layout read the address, the server drew the favorites toggle and the tree's open row at /wiki/page/<path>, and
 * the browser at /wiki/<path> took both out again.
 */

/** The id of the route that shows a wiki page. */
export const PAGE_ROUTE = '/page/[...slug]';

/**
 * The content path the page route was asked for, or '' on any other route.
 * @param {{ route: { id: string | null }, params: Record<string, string | undefined> }} event a load event
 */
export const openPagePath = ({ route, params }) => (route.id === PAGE_ROUTE ? (params.slug ?? '') : '');
