export function fence(text: string): string {
  const safe = text
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/gu, '')
    .replace(/<(?=\/?ghostmem_context\b)/giu, '&lt;')
  return `<ghostmem_context readonly="true">\n${safe}\n</ghostmem_context>`
}
