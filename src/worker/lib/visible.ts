export const visible = (text: string): string =>
    text.replace(
        /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g,
        (char) => `[U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`,
    );
