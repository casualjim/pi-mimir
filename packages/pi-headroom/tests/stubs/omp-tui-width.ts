// Test stand-in for omp's `@oh-my-pi/pi-tui/text/width`; the real one only exists inside the omp binary.
export function wrap(text: string, width: number): string[] {
	if (width <= 0) return [];
	const rows: string[] = [];
	for (const paragraph of text.split("\n")) {
		let row = '';
		for (const word of paragraph.split(" ")) {
			if (row.length === 0) row = word;
			else if (row.length + 1 + word.length <= width) row += ` ${word}`;
			else {
				rows.push(row);
				row = word;
			}
		}
		rows.push(row);
	}
	return rows;
}

export function padTo(text: string, width: number): string {
	return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}
