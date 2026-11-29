/**
 * omp-only subpath: text helpers of the reactive `@oh-my-pi/pi-tui`, which exists
 * only inside the omp binary. Pi's published pi-tui has no such module, so only
 * the omp entry (`extensions/headroom-omp.ts`) imports it.
 */
declare module "@oh-my-pi/pi-tui/text/width" {
 export function wrap(text: string, width: number): string[];
 export function padTo(text: string, width: number): string;
}
