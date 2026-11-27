export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
	let buffer: ArrayBuffer;
	if (data instanceof ArrayBuffer) {
		buffer = data;
	} else if (
		data.byteOffset === 0 &&
		data.byteLength === data.buffer.byteLength &&
		data.buffer instanceof ArrayBuffer
	) {
		buffer = data.buffer;
	} else {
		buffer = data.slice().buffer;
	}
	const digest = await crypto.subtle.digest("SHA-256", buffer);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
