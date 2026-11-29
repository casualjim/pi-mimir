import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { padTo, wrap } from "@oh-my-pi/pi-tui/text/width";
import { COMPRESSION_ENTRY_TYPE, compressionLines, registerHeadroom } from "./headroom-core.js";

// omp 19 replaced pi-tui's component API and refuses to load any extension that
// imports `@earendil-works/pi-tui`, so omp gets this entry: the same card as a
// `{ render(width) }` rows object, padded and wrapped to the transcript width.
function registerCompressionRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(COMPRESSION_ENTRY_TYPE, (message, { expanded }, theme) => {
		const lines = compressionLines(message, expanded, theme);
		return {
			render(width: number): string[] {
				const inner = Math.max(0, width - 2);
				return ["", ...lines.flatMap((line) => wrap(line, inner)), ""].map((row) =>
					theme.bg("customMessageBg", ` ${padTo(row, inner)} `),
				);
			},
			// Present only because this package typechecks against Pi's renderer type.
			invalidate(): void { },
		};
	});
}

export default function headroomOmpExtension(pi: ExtensionAPI): void {
	registerHeadroom(pi, registerCompressionRenderer);
}
