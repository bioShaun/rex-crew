/**
 * Bun 文本导入（`with { type: 'text' }`）的模块声明。
 * Bun 在运行时把文件内容作为默认导出的字符串提供；tsc 侧只做类型声明。
 */
declare module '*.toml' {
  const content: string;
  export default content;
}

declare module '*.md' {
  const content: string;
  export default content;
}
