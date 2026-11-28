export interface LeadingMentions {
  /** 句首连续 @mention 提取出的 handle（去重、按出现顺序） */
  handles: string[];
  /** 剥离句首 mention 后的正文；无 mention 时即为原文（trimStart 后） */
  body: string;
}

// §5.3 / D8：文本开头连续的 @handle（可带 : 或 ,，其后必须是空白或结尾）定址。
// 该正则同时是 CLI 与 TUI 的唯一实现，保证两侧对同一输入得到相同 body。
const LEADING_MENTION_REGEX = /^@([a-z0-9][a-z0-9_-]*)[,:]?(?:\s+|$)/;

export function parseLeadingMentions(text: string): LeadingMentions {
  const handles: string[] = [];
  let rest = text.trimStart();
  for (;;) {
    const match = rest.match(LEADING_MENTION_REGEX);
    if (!match) break;
    const handle = match[1];
    if (!handles.includes(handle)) {
      handles.push(handle);
    }
    rest = rest.slice(match[0].length);
  }
  return { handles, body: rest };
}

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
    recipients = parseLeadingMentions(text).handles;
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
