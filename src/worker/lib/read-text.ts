const CHUNK_BYTES = 64 * 1024;

export async function readText(
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number,
): Promise<string | null> {
    if (!body) return "";
    const reader = body.getReader({ mode: "byob" });
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let text = "";
    let size = 0;
    for (;;) {
        const { value } = await reader.readAtLeast(CHUNK_BYTES, new Uint8Array(CHUNK_BYTES));
        size += value?.byteLength ?? 0;
        if (size > maxBytes) {
            await reader.cancel();
            return null;
        }
        text += decoder.decode(value, { stream: true });
        if (!value || value.byteLength < CHUNK_BYTES) return text + decoder.decode();
    }
}
