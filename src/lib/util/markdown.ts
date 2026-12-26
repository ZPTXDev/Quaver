import { escapeMarkdown } from 'discord.js';

const httpUrl = /^(?:https?:\/\/[^\s<>]+|<https?:\/\/[^\s<>]+>)$/;

function findClosing(
    text: string,
    start: number,
    open: string,
    close: string,
): number {
    let depth = 0;
    for (let index = start; index < text.length; index++) {
        const char = text[index];
        if (char === '\n' || char === '\r') return -1;
        if (char === open) {
            depth++;
        } else if (char === close) {
            depth--;
            if (depth === 0) return index;
        }
    }
    return -1;
}

/**
 * Escapes markdown special characters in text while leaving masked links
 * (`[label](url)`) untouched.
 *
 * Discord does not process backslash escapes inside masked link labels, so
 * escaping characters there only makes the backslashes visible.
 * @param text - The text to escape.
 * @returns The escaped text.
 */
export function escapeMarkdownPreservingLinks(text: string): string {
    if (!text.includes('](')) return escapeMarkdown(text);
    let result = '';
    let lastIndex = 0;
    let index = 0;
    while (index < text.length) {
        if (text[index] !== '[') {
            index++;
            continue;
        }
        const labelEnd = findClosing(text, index, '[', ']');
        if (labelEnd === -1 || text[labelEnd + 1] !== '(') {
            index++;
            continue;
        }
        const urlEnd = findClosing(text, labelEnd + 1, '(', ')');
        if (urlEnd === -1) {
            index++;
            continue;
        }
        if (labelEnd === index + 1 || !httpUrl.test(text.slice(labelEnd + 2, urlEnd))) {
            index++;
            continue;
        }
        result += escapeMarkdown(text.slice(lastIndex, index));
        result += text.slice(index, urlEnd + 1);
        lastIndex = urlEnd + 1;
        index = lastIndex;
    }
    result += escapeMarkdown(text.slice(lastIndex));
    return result;
}
