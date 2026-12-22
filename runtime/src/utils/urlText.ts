/**
 * A URL written the way the URL standard writes it: an ASCII host in lower
 * case, no default port, the path resolved. A slash after the host is left out
 * when the text had none. So what is stored, compared, shown and requested is
 * the same text. Text that is no URL comes back as it is.
 */
export function normalizedUrlText(text: string): string {
  if (!URL.canParse(text)) return text
  const { href } = new URL(text)
  return !text.endsWith('/') && href.endsWith('/') ? href.slice(0, -1) : href
}
