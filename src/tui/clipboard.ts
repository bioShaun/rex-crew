/**
 * 生成标准 OSC 52 剪贴板写入转义序列（c = clipboard）
 */
export function formatOsc52(text: string): string {
  const base64 = Buffer.from(text, 'utf-8').toString('base64');
  return `\x1b]52;c;${base64}\x07`;
}

/**
 * 默认本机终端剪贴板写入器：仅在流可写时输出 OSC 52
 */
export function writeOsc52(
  text: string,
  writeFn?: (chunk: string) => unknown
): void {
  const fn =
    writeFn ||
    ((s: string) => {
      if (typeof process !== 'undefined' && process.stdout && typeof process.stdout.write === 'function') {
        process.stdout.write(s);
      }
    });
  fn(formatOsc52(text));
}
