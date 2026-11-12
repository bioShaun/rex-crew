export function parseRecipients(
  text: string,
  explicitTo?: string[],
  knownHandles?: string[]
): string[] {
  let recipients: string[] = [];

  // §5.3: 显式 --to 优先
  if (explicitTo && explicitTo.length > 0) {
    recipients = explicitTo.map((h) => (h.startsWith('@') ? h.slice(1) : h));
  } else {
    // 文本开头连续的 @handle（可带 : 或 ,）定址；句中的 @ 不算定址。
    let remaining = text.trimStart();
    const handleRegex = /^@([a-z0-9][a-z0-9_-]*)(?:[:,]|\s+|$)/;

    while (remaining.startsWith('@')) {
      const match = remaining.match(handleRegex);
      if (!match) break;
      const handle = match[1];
      if (!recipients.includes(handle)) {
        recipients.push(handle);
      }
      remaining = remaining.slice(match[0].length).trimStart();
    }
  }

  // 未知 handle 报错
  if (knownHandles && knownHandles.length > 0) {
    for (const r of recipients) {
      if (!knownHandles.includes(r)) {
        throw new Error(`Unknown handle: "${r}". Known handles: ${knownHandles.join(', ')}`);
      }
    }
  }

  return recipients;
}
