export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
	let input: BufferSource;
	if (data instanceof ArrayBuffer) {
		input = data;
	} else if (data.buffer instanceof ArrayBuffer) {
		input = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	} else {
		input = new Uint8Array(data);
	}
	const digest = await crypto.subtle.digest("SHA-256", input);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
