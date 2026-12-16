/** DeepSeek may finish an HTTP 200 response with an interrupted generation.
 * Keep the terminal usage and discard any unfinished function arguments.
 * https://api-docs.deepseek.com/api/create-chat-completion/
 */
export function isDeepSeekInterruption(provider: string | undefined, reason: unknown): boolean {
  return provider === "deepseek" && (reason === "insufficient_system_resource" || reason === "aborted");
}
