const DEEPSEEK_CITATION_MARKER = /\[(?:citation|reference):\d+\]/gi

export function stripDeepSeekCitationMarkers(content: string): string {
  return content.replace(DEEPSEEK_CITATION_MARKER, '')
}
