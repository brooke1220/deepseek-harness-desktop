export type DesktopPlatform = 'darwin' | 'linux' | 'win32'

export function chromiumUserAgent(
  chromeVersion: string,
  platform: DesktopPlatform = process.platform as DesktopPlatform,
): string {
  if (!/^\d+(?:\.\d+){3}$/.test(chromeVersion)) {
    throw new Error('Chromium version is unavailable')
  }
  const operatingSystem = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${operatingSystem}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`
}
