const replacement = '[REDACTED]'

// Preserve the surrounding configuration syntax while masking credential values.
const credentialName = String.raw`(?:[a-z\d]+[_-])*(?:api[_-]?key|access[_-]?key[_-]?id|private[_-]?key|secret(?:[_-]?(?:access[_-]?key|key|token))?|(?:access|auth|refresh|session)[_-]?token|token|pass(?:word|wd)|client[_-]?secret)`
const assignments = new RegExp(
  String.raw`(\b${credentialName}["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[REDACTED\]|[^\s"'&;,<>，。；、）】\]}]+)`,
  'giu',
)
const standaloneCredentials =
  /\b(?:AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|AIza[\w-]{35}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[\w-]{8,}|xox[baprs]-[\w-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|sk-[\w-]{8,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b/gu

export function redact(text: string): string {
  return text
    .replace(
      /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu,
      replacement,
    )
    .replace(
      /\b([a-z][a-z\d+.-]*:\/\/)[^\s"'<>/@]+(?::[^\s"'<>/@]*)?@/giu,
      `$1${replacement}@`,
    )
    .replace(
      /(\b(?:Bearer|Basic)[ \t]+)[A-Za-z0-9+/_.=-]{8,}/giu,
      `$1${replacement}`,
    )
    .replace(assignments, (_match: string, prefix: string, value: string) => {
      if (value.startsWith('"') || value.startsWith("'"))
        return prefix + value[0] + replacement + value[0]
      return prefix + replacement
    })
    .replace(standaloneCredentials, replacement)
}
