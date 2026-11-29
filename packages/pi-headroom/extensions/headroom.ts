import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { COMPRESSION_ENTRY_TYPE, compressionLines, registerHeadroom } from "./headroom-core.js";

function registerCompressionRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(COMPRESSION_ENTRY_TYPE, (message, { expanded }, theme) => {
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(compressionLines(message, expanded, theme).join("\n"), 0, 0));
		return box;
	});
}

export default function headroomExtension(pi: ExtensionAPI): void {
	registerHeadroom(pi, registerCompressionRenderer);
}
