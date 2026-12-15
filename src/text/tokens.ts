/**
 * About four characters a token for English prose; code and other scripts run denser. Used where
 * a size is needed before the provider has counted, the same way on every engine.
 */
export const CHARS_PER_TOKEN = 4;

export const tokensOf = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);

export const charsOf = (tokens: number) => tokens * CHARS_PER_TOKEN;
