// Patterns such as /\/+$/ rescan a long run of the character from every start
// position, so a crafted value can hold the server up. These read each
// character at most once.

export function trimStartChars(text: string, chars: string): string {
  let start = 0;
  while (start < text.length && chars.includes(text.charAt(start))) {
    start += 1;
  }
  return text.slice(start);
}

export function trimEndChars(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function trimChars(text: string, chars: string): string {
  return trimEndChars(trimStartChars(text, chars), chars);
}
