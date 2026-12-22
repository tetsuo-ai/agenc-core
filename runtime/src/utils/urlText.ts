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

/** The regular expression source of a pattern in which `*` stands for any text. */
function wildcardSource(pattern: string): string {
  return pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
}

function writtenUrlMatches(url: string, pattern: string): boolean {
  return new RegExp(`^${wildcardSource(pattern)}$`).test(url)
}

/** The same for the URL that is requested. `:*` after the host is any port. */
function requestedUrlMatches(url: string, pattern: string): boolean {
  const [withPort, origin] = /^([^/]*\/\/[^/]+):\*(?=\/|$)/.exec(pattern) ?? []
  let source = wildcardSource(normalizedUrlText(pattern))
  if (withPort !== undefined && origin !== undefined) {
    const host = normalizedUrlText(origin)
    const rest = normalizedUrlText(origin + pattern.slice(withPort.length)).slice(host.length)
    source = `${wildcardSource(host)}(?::[0-9]+)?${wildcardSource(rest)}`
  }
  return new RegExp(`^${source}$`).test(normalizedUrlText(url))
}

/**
 * Whether a pattern of an allowlist covers a URL. "https://example.com/api/*"
 * covers "https://example.com/api/x", but not "https://example.com/api/../x",
 * which is requested as "https://example.com/x".
 */
export function isUrlAllowedBy(url: string, pattern: string): boolean {
  return writtenUrlMatches(url, pattern) && requestedUrlMatches(url, pattern)
}

/**
 * Whether a pattern of a denylist covers a URL, however the URL is written:
 * "https://example.com/*" also covers "HTTPS://Example.com:443/x".
 */
export function isUrlDeniedBy(url: string, pattern: string): boolean {
  return writtenUrlMatches(url, pattern) || requestedUrlMatches(url, pattern)
}
